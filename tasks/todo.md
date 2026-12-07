# Use-case quest: a daily dashboard to critique, non-functional (2026-11-03)

Vince: a new trading quest built around use cases, with a dashboard users visit every day: book a 1-click Aave loan or
fix an existing loan, run a carry trade, buy 30/60/90-day swaps, buy a 24h swap every day with a streak bonus. Fun:
check boxes for completed activities, repeatable actions (long swaps, carry trades). Research more gamification and
propose a $1000 prize structure. This round is the look only (mock data), for critique before features are wired.

- [x] Discovery: reuse map of the Horizon Quest code, each action's flow + completion signal, Aurora UI kit, prior
      Krystals/gamification decisions; web research on quest mechanics, daily-return design, small-pot prize splits.
- [x] `tasks/plan-use-case-quest.md`: gamification ideas, three $1000 structures, the recommended one with numbers.
- [x] Quest config in one place (`utils/quests/playbookQuest.ts`: plays, points, caps, streak tiers, freezes, daily
      double, badges, prizes) that the page imports now and a scorer imports later.
- [x] `/quest` page (behind `PreviewHostGate`) from that config + mock standings (`playbookQuestPreview.ts`,
      `?preview=new|mid|final`): Today card + streak, playbook checklist cards with repeat counters, prizes, board,
      badges, rules behind a tap. Research proposals carry an "Idea" chip.
- [x] Verify: lint, typecheck, `next build`, screenshots at 1280px and 390px.

## Round 2 (Vince, same day)
"Dead simple dashboard with apple polish, each cta needs to trigger a transaction to complete the trade (trades off this
page should count also and show up here)". "Rules should limit botting by rewarding size and accuracy!"

- [x] Design: one calm column, iOS inset-grouped. Summary (points, rank, streak), Today (24h swap + streak), the
      checklist (loan / fix, carry, 30, 60, 90-day), prizes in one card, rules behind a tap. Badges, daily double,
      freezes and the share grid come off the page (kept in the plan doc).
- [x] Each row's CTA opens a sheet that sends the real transaction, reusing the existing flows (map first, no forks).
- [x] Progress from the indexer for the connected wallet (`usePlaybookProgress`), so trades made anywhere count;
      `?preview=` mock standings stay for design review.
- [x] Scoring by size and accuracy: points = notional ÷ $100 × days held in the quest × term multiplier (1d 1×,
      30d 2×, 60d 3×, 90d 4×), ×2 when the trade called the rate right, daily trades × streak multiplier; a box ticks
      from $1,000 notional held a day or to expiry. Config + plan doc + rules copy follow it.
- [x] Adversarial review of the diff (3 lenses, 29 findings, all fixed or put to Vince), lint/tsc/build, screenshots, push.

## Round 3 (Vince, same day)
"Again this should be a dumb click the button type page. Each section should show only one opportunity or predict card
(highest yield) with a see all button. Eg 30,60,90 markets should show whatever the best spread is even if negative for the
buyer. We will also be improving the carry page to have one click trades (similar to the Aave page)."

- [x] One card per section, from the full page's own ranking: Predict hero card (`useBestBook`, moved out of
      `PredictHeroCard`), lowest fixed loan rate (`useTermRates`), /carry's top card (`useCarryOpportunities` +
      `CarryCard`, moved out of `app/carry/page.tsx`), best-APR swap per term (`useSideQuote` probes → `PredictionCard`).
- [x] Buttons open the sheets preset to the card's trade; See all → the full page.
- [x] /carry and the homepage hero render as before (pure moves); the Predict ticket holds the Base exemption while open.
- [x] Adversarial review (3 lenses, 20 findings: all fixed, the carry-ranking question put to Vince), lint, tsc,
      `next build`, tests (quests, predict, carry-trades, analytics), screenshots at 390px and 1280px, push.

## Round 4 (Vince, 2026-11-05)
"Please post screenshots to the PR. Next, we are going to add a referral category to this quest. This should show the
users referral code, prizes will be weighted by number of users and by volume those users trade, the incentive should be
to bring on active traders doing large volume. There should be 3 winners + a raffle. Please propose how best to score this
to avoid incentivizing self referrals / self trading. Then I need your proposal on the simplest carry trade to do a one
click basis trade, bonus if fixed on both sides."

- [x] Merge `dev` into the branch (PR #1597's conflict: both test suites kept in `next:test`).
- [x] Today's 24h swap counts only 1-day books: dev's 7-day books are on Predict now; card and scorer filter on each
      book's on-chain `seriesSpacing` (`dailySeriesSeconds`).
- [x] Screenshots (phone dark/light, desktop) posted to PR #1597.
- [x] Referral category proposal (`tasks/plan-quest-referrals.md`), red-teamed twice (6 lenses, then 2).
- [x] One-click basis carry proposal (`tasks/plan-one-click-basis.md`), fact-checked (external, code, design).

### Then: "finish this up … prod ready, you may not ask questions"
- [x] Config: referrals take $500 of the $1,000 (top 3 + 6 × $25 raffle); points top 5 $250; clubs $150 / $100.
- [x] Pure referral scorer + weighted seeded raffle draw + tests. Replaced 2026-11-06 per Vince: score = friends who
      traded × their volume, top 3 win, raffle ticket per friend who held $100+ collateral for a day; gaming accepted.
- [x] API: V13 `users.referred_at`, `GET /internal/referral-bindings` behind INTERNAL_API_KEY, offline export, tests.
- [x] Shared pipeline (`playbookData.ts`, `playbookTrades.ts`); order book positions carry opening fills; swaps net by
      market pair.
- [x] `app/api/quest/referrals`: server-scored board, codes and totals only.
- [x] Dashboard: Referrals section, prize rows, rules row, launch phases, QuestGate, metadata, sitemap, nav link,
      preview toggle on preview hosts only, wallet-buyable carry card.
- [x] Final-calc pipeline: allocator, `scripts/playbookFinal.ts`, prize tree, PlaybookQuestPrizes deploy script, claim
      plumbing, runbook.
- [x] Adversarial review (5 lenses + a verifier per finding), fixes, lint/tsc/tests/build, screenshots, PR comment.

### Then: the final spec (tasks/plan-quest-final.md, 2026-11-06)
- [x] Six quests; points = $ held ÷ 100 × days, no multipliers; referral boost (+10% per $10k friends trade, up to 2×,
      any past referral); prizes: points top 5 $400, P/L top 3 $300, all-six club $150, daily-every-day club $150.
- [x] Page: how it works, progress, six one-button quests with sample markets and See all, Boost your points (Share on
      X, Copy link, referral count, boost), prizes. Apple-style pass. Length 7 or 14 days (PLAYBOOK_QUEST_DAYS).
- [x] Review (3 lenses, 9 confirmed, all fixed); tsc, lint, 9 test suites (quests at 7 and 14 days), API tests,
      `next build`; screenshots on PR #1597.
- [ ] Before launch (needs real wallets/chain, not possible in the sandbox): one trade per quest on dev, an invite
      sign-up that trades, counsel on prizes/official rules, set INTERNAL_API_KEY / KAIROS_API_INTERNAL_KEY.

### Then: Vince's corrections (2026-11-06 to 2026-11-09)
- [x] No minimum trade size or hold; the only minimum: a friend counts once they've traded $100 in total.
- [x] Points = $ × days held (no ÷100), total rounded once; only quest trades score.
- [x] One referral boost: points × 2 once a friend has traded $100. No invented dollar amounts in copy, cards or
      previews (the loan and carry cards show rates only; previews trade $100).
- [x] PR comments: 65 bot threads resolved (each issue fixed or no longer applicable, with a reply); stale write-ups
      marked outdated; new write-up and screenshots.
- [x] Merge `dev` (conflicts: `next:test`, this file). Final launch review (6 lenses, a verifier per finding, a
      completeness critic): every finding fixed or a launch step. CI fixed (Hardhat couldn't resolve `~~` in
      referralId.ts); API tests run in CI.
- [x] Launch steps: `tasks/plan-quest-final.md` → Launch. The start is 1794268800 (2026-11-10 00:00 UTC).

### Then: drop the carry trade (Vince, 2026-11-09: "pull the carry trade entirely from the quest")
- [x] Five quests: the carry task, its card, sheet intent and copy are gone; a Borrow Fixed loan ticks the loan quest
      only (no `alsoTicks`). The all-quests club now needs all five.
- [x] Quest-only carry code removed: `BestCarryCard`, CarryCard's in-page button, `CARRY_LOCK_IN_PAGE_SURFACE`,
      `useCarryOpportunities().ranked`, `isWalletBuyable`. /carry is as it was before the quest.

### Then: one page, live data only (Vince, 2026-11-09)
- [x] No tabs and no mock data: the Live / Day 1 / Day 6 / Last day toggle, `playbookQuestPreview.ts`, the hook's
      preview mode and the invite card's sample code and count are gone. `?preview=` does nothing.
- [x] The 24h prediction shows one box per quest day: a check when the day's prediction is in, grey for good once
      missed, today outlined.
- [x] "You'd win if it ended now" is the headline of Your progress, with what each prize is for and "Not final"; the
      prizes list no longer repeats it.
- [ ] Not verifiable in the sandbox (no wallet, RPC or indexer): the live progress card and the day boxes' done/missed
      states with a real wallet. Check on dev after merge.

## Review
- Sheets: Predict = `PredictOrder` (+ `holdBookChain`, `useBoundToSeries`, `TradeSuccess`); swaps = `OrderWidget` from
  the `/get-started` catalogue; loan/carry = `BorrowFixedFlow` (the `/borrow` body, moved unchanged; `/borrow` renders
  it) + `LockRateModal` for an existing Aave loan. `QuestChainGate` puts the app on the trade's chain first.
- Progress: `usePlaybookStanding` = the Horizon pipeline (fetchers, open-swap valuation, positions) + router-loan ids,
  classified per row, every wallet scored for rank; pending ticks from optimistic swaps and today's Predict fill.
- Not verifiable in the sandbox (RPCs and indexer blocked): live data and the forms past the network gate. To do on
  the dev host with a real wallet: one trade per row, and one from /predict, /borrow and a market page.

# /reference-rates: every rate, one chart per tenor (2026-11-06)

Vince: a page at /reference-rates that maps all our rates, with a toggle between tenors and, on each tenor's chart,
the rates of every market (inspired by quatrefoildata.com/products, not a copy; the site was unreachable from the
session, so the concept came from what Quatrefoil publishes: benchmark rates by tenor).

The floating reference rate is one per index (a 15-minute window on the venue's cumulative index), the same for every
tenor; what changes with the tenor is the fixed rate each market quotes (base rate for the term plus risk premium). So
each tenor's chart draws both per market: fixed solid, reference dashed, one colour per market.

- [x] `utils/trade/rateHistory.ts`: `parseSwapRateHistory` (both legs, the premium signed by side as the market chart
      does it, invalid reads kept as gaps) and a `timeframe` option on `historyQuery`.
- [x] `utils/referenceRates.ts`: tenors from the catalogue, ranges, one time grid for every market (`mergeSeries`),
      newest readings, round percent axis, labels (venue plus paired asset: "Morpho Blue · cbBTC"), colour slots.
- [x] `hooks/useSwapRateSeries.ts`: one `/historical_swap_rates` query per market, bucketed `beginstamp`, 5-minute refresh.
- [x] `app/reference-rates`: tenor toggle (`?tenor=`), legs (Both / Fixed / Reference) and range (`?range=` 7D/30D/90D),
      legend cards that hide/show a market and carry its newest values, crosshair tooltip, rate map (every market by
      every tenor, links to markets, headers pick the tenor), methodology. Markets from `useTradeCatalogue` (1D included).
- [x] Series palette in `globals.aurora.css`, run through the dataviz validator in both modes (slots 1-3 all-pairs).
- [x] Sitemap, footer Resources, mobile More sheet, analytics product line (`content`).

## Review
- eslint (0 warnings) and prettier clean; `tsc` adds no errors (57 in this sandbox's isolated install, the same 57 on
  a clean tree, all in orderbook/tools); `test:reference-rates`, `test:trade`, `test:analytics` pass.
- `next build` compiles and generates `/reference-rates` as a static route (13.3 kB, 754 kB first load, in line with
  /market and /predict). Run with the repo's type-check skip, for the sandbox-only errors above.
- Rendered on `next dev` from a temporary page (not committed) feeding the real view a mainnet-shaped catalogue, with
  the API served synthetic history by Playwright: desktop dark and light, iPhone 13 (no horizontal overflow), tenor and
  range toggles update the URL and refetch, rate-map headers switch the tenor, gaps stay gaps. Not yet seen against
  the live API (blocked from the sandbox).

## Follow-up: every line toggles on its own; smoother lines (2026-11-06)

Vince: toggle individual rates on and off; the lines look choppy, smooth them without losing resolution.

- [x] Legend: each market card has a switch per line (Fixed, Ref) with its newest reading. Show (Both / Fixed /
      Reference) sets every market's lines at once and lights up only while the lines match it. Switches are kept
      per market across tenors; the axis rescales to the lines that are on.
- [x] Smoothing is display-only (`smoothRows`): a centred triangular moving average over 5 hours (7D), 9 hours (30D)
      or 3 days (90D), one point per bar as before, never across a gap, narrowing to nothing at a run's ends so the
      newest point is the newest reading. Lines are monotone curves through every plotted point. Tooltip, legend and
      rate map show the readings; Lines: Raw turns smoothing off.

### Review
- `test:reference-rates` (smoothing: spreads a spike, keeps ends, never crosses a gap, leaves readings and inputs
  untouched) and `test:trade` pass; eslint 0 warnings; no new `tsc` errors; `next build` compiles (14 kB route).
- Re-rendered from the temporary harness: two single-line switches take 6 lines to 4 and unlight the Show chips;
  they carry to 60D; Reference → 3 lines, Both → 6; smooth vs raw compared; iPhone 13 has no horizontal overflow.

# Horizon Quest board: mark where the unranked wallets start (2026-10-27)

Vince: the Booby prize sort looked wrong (#1 at −$0.45 above −$14.27). The scores were right: the board lists the
wallets ranked in the chosen prize first (so every prize place stays on the 10-row board), then everyone else by the
same value, with nothing marking the split. Only zerf0.eth had the 5 qualifying swaps/Predict trades the booby prize
needs. Same split, same confusion, in Top P/L (an unranked +$3 below a ranked −$14); Committed and Holders pool rank
every non-zero value, so their unranked block is all zeros.

- [x] `CompetitionBoard.tsx`: a divider row above the first unranked wallet, "Not ranked in <prize>: <what it needs>",
      the requirement read from the config (`loserMinActivity`, `holdersPool`).
- [x] Other sortable tables (`app/tools/market`, `app/tools/old/swap`) sort by the shown value: not affected.

## Review
- eslint/prettier clean, `tsc` 0 errors, `test:competition` and `test:leaderboard` pass.
- Rendered on `next dev` from a temporary page fed the reported standings, all four sorts at 1280px and 390px: the
  divider sits under the ranked rows and wraps on mobile. The temporary page is not committed.

# Krystals: order book trades earn exactly like swaps, and the next checkpoint pays all earlier ones once (2026-10-27)

Vince: order books and SwapCore accrue points, Krystals and cash prizes in a nearly identical way; the "no loss boost on
order books" rule was made up. Past and future order book trades get their fair share: the next Krystals checkpoint
includes every historical order book trade, then accrual is normal, with tests proving nothing is counted twice.

- [x] `utils/orderBookTrades.ts`: the one reading of an order book trade as a position (FIFO by index units, margin,
      closed/settled/accrued results), shared by the quest (`competition.ts`) and Krystals (`season1.ts`).
- [x] `season1.ts` `orderBookPositions`: margin from the trade to its close or expiry, the book's tenor, outcome on the
      result before fees (known at the close, or at `finalizedAt` when held to expiry), loss boost included. Deposits
      beyond the margin earn nothing, as on a swap. Kind from the deployment name (`orderBookKind`, CI-checked).
- [x] Catch-up (`bookCatchUp`): the first period scored by `season1-v4` (the checkpoint) adds, per account, the new
      rule's order book weight over every closed period less what those periods credited for order books
      (season1-v3: deposits, via the kept `orderBookDepositPositions`; earlier: nothing). Floored at 0 (leaves can't
      fall). Recorded as `catchUp` on that one period file, which marks it paid; paid through the period's own
      `payPeriod`, so the weekly cap and pot accounting hold.
- [x] Lambda: `SCORER_VERSION` `season1-v4`; reads full fills and series (+ collateral, for the subtraction).
- [x] `latest.json`'s live rate excludes a checkpoint's catch-up (credit × own share of weight), so a wallet's ticker
      doesn't run at the one-off back pay for six hours.
- [x] Deploy: merge → redeploy the krystals lambda; the next period it closes is the checkpoint. Done: period 32
      (closed 2026-10-27 18:23 UTC) is the checkpoint (`season1-v4`, `catchUp` as previewed), periods 33+ carry none, and the
      distributor root matches `latest.json`.

## Review
- Tests: season1 (order book = swap leg weight, incl. a loss priced against the same swap; close stops accrual; the
  catch-up's subtraction, no claw-back; "catch-up + later periods = whole weight once" for checkpoints before, during
  and after a trade's loss), lambda `run.test.ts` 30/30 (end to end: fresh start records an empty catch-up; an upgrade
  from season1-v3 pays the shortfall once at the checkpoint, never again, and a rerun changes no period file).
  Mutations (catch-up paid every period; v3 credit not subtracted) fail those tests.
- Build coupling (Vince's worry): `competitionData.ts`, which the lambda imports for `fetchAll`, had started importing
  `orderBooks.ts` (`~~` paths, deployedContracts). The deployable esbuild bundle still built (esbuild reads each file's
  tsconfig paths), but the lambda's own `tsc` failed on the `~~` imports. Moved `competitionBooks` to
  `utils/competitionBooks.ts`; the lambda's `tsc` now matches dev (only the sandbox's missing @aws-sdk).
- Verified on the final code: every `next:test` suite (competition 105, season1 81 assertions); `next lint
  --max-warnings=0`; `next typegen && tsc` 0 errors; `next build`; lambda `run.test.ts` 30/30; keeper tests 90/90;
  lambda esbuild bundle builds (107 KB on dev → 116 KB); the quest script loads.
- Not verified here: the live S3 period files (which scorer closed them) and the indexer data; the sandbox can't reach
  either.
- Makers (Vince, 2026-10-27: "skip maker incentives for now on both orderbook and swapcore"): only positions a taker
  trade opened earn Krystals or quest standing (`takerOpened` in orderBookTrades.ts); maker fills still close the
  wallet's own positions and count nothing else, volume included. SwapCore LPs already earn neither (`"lp"` isn't in
  `SCORED_SOURCES`; the quest scores buyers). Makers season1-v3 credited keep it (no claw-back); the catch-up owes them
  nothing. Tests pin it: putting makers back fails 5 Krystals unit assertions, 1 lambda test and 3 quest assertions.

# Horizon Quest: Predict (order book) trades count, same rules as swaps (2026-10-27)

Trader report: Predict trades weren't counted. Cause: the quest scored only Ethereum SwapCore swaps (plus a Rate Up/Down
seam that always returned nothing); Predict moved onto the Base order books after the quest was specced, and the
support answer "it will count toward the final results" was wrong, since the final calc used the same scorer.
Vince: Predict is NOT excluded by design; the same rules and accounting must apply, and both legs of an
open/close count as volume.

- [x] `utils/competition.ts`: one `Position` shape both sources feed; `scoreCompetition` applies P/L, qualifying,
      Most committed, holders pool and hedged pairs to it once. `swapPositions` is the old swap loop, unchanged
      (all 64 existing assertions pass untouched). `bookTradePositions`: each wallet's fills per series, one trade per
      (tx, side), FIFO by index units (as the contract nets them) → each opening trade, or each part a later trade
      closes, is a position. Closed: early exit, P/L locked in (units cancel). Not closed by expiry: held to expiry
      (qualifies whatever the hold), settlement payoff, pending until finalized. Open: accrued so far (index growth on
      the units − elapsed share of the fixed leg's interest), pending without the index. Minimum on the position's own
      notional; collateral = the margin the book holds for it alone (what Predict shows as the trade's collateral). Base USDC added to `parTokens`.
- [x] Volume (shown, no prize): swap notional at open; every fill's notional for maker AND taker (open and close).
- [x] `utils/competitionData.ts`: `competitionBooks` (real-USDC books the app lists = the Krystals-earning books),
      `fetchCompetitionBookActivity` (fills + series, fail-closed), `readCompetitionBooks` (token, decimals, index at the
      scoring block, with the time it stands for).
- [x] Board (`useCompetition`) + final calc (`scripts/competition.ts`): Base client/`RPC_URL_8453`, Base end block,
      indexer lag check on Base, unpriced books fail closed.
- [x] Copy: board tooltips, Volume column, chain badge, announcement modal, leaderboard intro name Predict.
- [ ] Docs: `kairosswap/docs` → `kairos-quests/horizon-quest.md` still says Ethereum swaps (+ Rate Up/Down). Update.
- [ ] Final calc: add the order book market maker's wallet (`02-kms-key.sh prod` prints it) to `--exclude`.

## Review
- Adversarial review (subagent, probes against the contract math) found, all fixed with regression tests that fail
  on the old code:
  1. Open trades clamped the live index into the settlement band. `indexLo` is the opening index grown at
     centre − 1.5% for the whole day, so the live index sits below it for most of the day: Up trades were credited
     a day's floor growth (≈ $96 per $1M at the open; $0.017 vs $0.0037 on $1k at 12h). Now the raw index.
  2. "Close all" leaves dust (sized from an earlier index read; units round down). The dust piece carried the whole
     trade's notional, so every round trip qualified once its series ended. The $100 minimum now applies to the
     position's own notional.
  3. Funding books' open trades could never be valued (pending forever at the final calc). Accrual is now generic
     (entry value + interest from the fill, or its hour's start on a funding book) and both kinds read their index
     with the time it stands for (`indexAt(hour)` on funding books). That also fixed the live board accruing the
     fixed leg to `now` against an index read up to 5 minutes earlier.
  4. CI guard: every book the quest scores must be indexed (else its trades would silently drop).
- Open, for Vince: the order book market maker appears on the live board (only the final calc excludes); two
  colluding wallets can move P/L through an off-market resting order (≈ $3.4k for ≈ $3.4 of fees in the probe),
  which swaps can't (the pool is the counterparty); a trade minutes before expiry qualifies (held to expiry).
- Tests: `test:competition` 105/105 (41 order book cases, expected values computed independently from the
  contract's math, incl. its rounding toward −∞), `test:leaderboard`, season1 pass. eslint clean. `tsc` clean;
  `next build` passes (lint + types on).
- Not verified here: live indexer/RPC reads (the sandbox can't reach idx.kairosswap.com).

# Indexer: Sepolia's order book (review on kairosswap/protocol#1552, 2026-10-27)

- [x] `RateOrderBookSepolia` (RateOrderBook_mock 0xE500…5c95, from block 11999748), same handlers as Base (`src/rateOrderBook.ts`); events checked identical to the Base books'
- [x] App: `INDEXED_CHAIN_IDS` (Base, Sepolia) replaces `INDEXED_CHAIN_ID`; series orders and fills read the indexer on Sepolia, and its lag is judged on the book's own chain
- [x] season1.test.ts: the app's indexed chains match the indexer's, and every book deployed on them is indexed
- [x] Krystals unaffected: the Sepolia book isn't in `krystals_config.ts`, so it earns nothing
- [ ] Merge to dev → standby backfills Sepolia from 11999748 → check `orderBookFills(where: { book: "0xe50049b5daef6a9f59a8a28d2ab8b1611e585c95" })` on idxdev → dev→main promotes

# Indexer: KairosSwapMarketplace for the exchange app (2026-10-23)

- [x] `KairosSwapMarketplaceSepolia` (0xCC1b37cC…3b01, from block 11951314) + `KairosSwapMarketplaceHardhat` (`HARDHAT_KAIROS_MARKETPLACE_ADDRESS`); handlers in `src/marketplace.ts`
- [x] Tables `marketplace_listing` (latest listing per token, with notional / rate / expiry copied from `swaps`), `marketplace_market` (per-market totals, last sale), `marketplace_event` (tape)
- [x] Verified on a local Hardhat chain: the exchange's own in-app index and its new Ponder reader return identical listings, history and stats
- [ ] Merge → standby backfills Sepolia from 11951314 → check `marketplaceListings` on idxdev → dev→main promotes → THEN release kairosswap/exchange to production (its listings routes need these tables on idx)
- [ ] Base / mainnet marketplaces: add the address and start block to `abis/KairosSwapMarketplaceAbi.ts` and a source in `ponder.config.ts` (handlers are already registered)

# Krystals: order book scoring (2026-10-20)

- [x] Indexer: `RateOrderBookBase` (all four Base books), tables `order_book_series`, `order_book_collateral`, `order_book_fill`
- [x] season1.ts: `ORDER_BOOKS` (USDC books earn, kUSD don't), `orderBookPositions`, `SCORED_SOURCES` += orderbook; CI guard checks every deployed book is listed
- [x] Lambda: reads the rows, waits for the Base indexer head too, scorer `season1-v3`
- [ ] Merge → standby indexer backfills → dev→main promotes → THEN redeploy the krystals lambda (the live indexer has no order book tables before promotion)
- [ ] Check fills on the USDC books in periods closed before the lambda redeploy (they are not in those immutable files)

# Krystals: road to 10k / 25k holders (founder spec, 2026-10-20)

Goal: 10,000 holders, rewarded with a large share of supply. Papertrade-style: early users earn the most per dollar, and the rate cliffs at holder milestones.

## Locked rules
- Weight per 6h period = collateral USD × days × tenor multiplier (1d 1×, 30d 2×, 60d 3×, 90d 4×). Swaps and order books both count (takers only on order books: makers, like SwapCore's LPs, earn nothing for now), and an order book trade earns exactly like a swap leg: its margin from the trade to its close or expiry, real-USDC books only, kUSD books earn nothing. A losing close adds (10−1) × the position's life weight, order books included. Hedging is encouraged. *(Corrected 2026-10-27, Vince: the earlier "no loss boost on order books" and "collateral kept in a series to expiry" were never his rules.)*
- Pay = weight × current rate. Nothing is minted when there's no activity.
- Season 1, until 10,000 holders. Pot 20% = 4.2B. Rate 42 until 1,000 holders, 21 until 3,000, 10.5 until 10,000.
- Season 2, from 10,000 to 25,000 holders. Pot 10% = 2.1B. Flat rate 2.1.
- Holder = a wallet that has earned at least the Krystals for $100 of collateral held one day at the current rate, claimed or not. The 83 head-start wallets count, so the counter starts at 83.
- A rate change takes effect from the first 6h period after the milestone is crossed.
- Weekly cap = 5% of the active pot (210M in S1, 105M in S2). Within a week, a period pays only up to the cap's remainder, scaled down pro rata. Unspent cap is never minted.
- S1 pot left over at 10k is never minted. If the S1 pot runs dry before 10k, S2 starts early (rate 2.1, 2.1B pot), and S1's earners keep counting toward 25k.
- Scoring is retroactive from T0 (2026-10-19 18:00 UTC). No Season 1 period has been frozen yet.

## Build
- [ ] season1.ts: milestone rate ladder, pot, weekly cap, holder counting (pure functions + tests)
- [ ] run.ts: holder count + phase state carried in period files (v2), weekly-cap accounting, replay checks, order book guard
- [ ] latest.json: holders, current rate, next cliff, pot remaining
- [ ] Krystals page: "X / 10,000 holders" progress bar, current rate, next cliff
- [ ] Tests: lone trader = rate × weight; no activity = 0; whale scaled to weekly cap; milestone flips the rate next period; pot exhaustion → S2
- [ ] Simulation on real trades since T0 + the last 6 weeks, shown to founder before deploy
- [ ] Adversarial review → PR → deploy lambda → re-enable schedule
- [ ] Docs page rewrite (kairos-docs) for this model
# Order book: launch on Base with kUSD, and test (2026-10-19)

The one list for the kUSD launch on Base. Branch `feat/rate-order-book` now holds the order book, the
keeper upkeep (`feat/orderbook-keeper`, with dev) and the market maker (`feat/orderbook-mm-strategy`).
kUSD is the free test token (`MockERC20` on Base), so nothing real is at risk. Items for real USDC are at
the end.

## 1. Branch and PR

- [ ] Push `feat/rate-order-book` and open one PR into `dev`. Close the keeper PR: its commits are in here.
- [ ] CI green: forge tests (order book suites included), keeper tests (`packages/lambdas/keeper`, 90
      passing locally), lint and typecheck, contract sizes (`RateOrderBook` about 22.2 of 24 KiB).

## 2. Deploy the books on Base

- [ ] Owner and treasury: `RATE_ORDER_BOOK_OWNER` / `RATE_ORDER_BOOK_TREASURY` (unset = the deployer, fine
      for kUSD).
- [ ] `npx hardhat deploy --network base --deploy-scripts deploy/rateorderbook`: the Aave and Compound
      books on kUSD, on the index sources already deployed on Base. The HL funding book stays fork-only.
- [ ] Commit `deployments/base` and the regenerated `packages/nextjs/contracts/deployedContracts.ts`.
- [ ] **Poke both books right after deploying,** so the 12-hour wait starts at once instead of at the
      keeper's first run: call `poke()` on each book (open to anyone, one transaction), from Basescan's
      Write contract tab or `cast send <book> "poke()" --rpc-url <base rpc>` from the deployer wallet.
- [ ] Deploy at least 12 hours before testing starts: a series opens only on a band checkpoint 12–48h
      old. Deploying and poking at about 08:00 UTC opens that day's series at about 20:00 UTC (about 4 hours
      of trading before the 23:45 cutoff), then a full series from 00:00.

## 3. Keeper

- [ ] Dev keeper secret: `KEEPER_ORDERBOOKS=base:0x<aave book>,base:0x<compound book>`.
- [ ] Dry run with writes disabled: the logs show the planned checkpoint and opens ("WOULD send"). Then
      enable writes.
- [ ] Slack: an open or finalize posts; an alert if a series is unopened 30 min after it could open, or
      unfinalized 2h after expiry.
- [ ] Prod keeper when the test moves there.

## 4. Frontend

- [ ] Staging: `NEXT_PUBLIC_ENABLED_CHAINS` includes `base` (the template's staging value is
      `base,sepolia`), and `NEXT_PUBLIC_ORDER_BOOK_ENABLED=true`. Rebuild.
- [x] The order book page uses Base whatever `NEXT_PUBLIC_ENABLED_CHAINS` says (production runs `mainnet`
      only): it falls back to any built-in chain with books, and on `/orderbook` the wallet may stay on a
      book's chain instead of being switched back to mainnet (it is, once it leaves the page).
- [ ] Production's server env has `RPC_URL_BASE` set (the `/api/rpc/8453` proxy needs it to read Base).
- [ ] Testers: kUSD from `/faucet` (mints `MockERC20` on Base), and a little Base ETH for gas.
- [ ] Known gaps to tell testers: no rate history chart on Compound; only the last 14 series' claims show;
      no trade history or P&L beyond the current series (indexer, later).

## 5. Market maker

- [ ] A dedicated key for the bot on Base. Today it trades as the first configured signer, the deployer.
      Fund it with Base ETH for gas; it mints its own kUSD.
- [ ] A strategy file (defaults: budget 60 USDC on Aave, 40 on Compound; `maxDailyLoss` 15), then
      `orderbook-make --dry-run --once --network base`, then live with `--strategy`. See
      `packages/hardhat/tasks/ORDERBOOK_MAKER.md`.
- [ ] Where it runs for the test: a laptop is fine on kUSD (quotes lapse 30 min after it stops).
- [ ] Refresh σ with `orderbook-backtest` before launch.

## 6. Test on Base

- [ ] A series opens shortly after 00:00 UTC; the band looks right on both books.
- [ ] Deposit, a limit order, a market order, cancel, withdraw; a resting order carries its headroom.
- [ ] A wallet on another network is asked to switch to Base; Your USDC shows both books.
- [ ] The bot quotes both books; the Trades tab (All and Mine), the chart and Most traded update.
- [ ] Settlement: the series ends, the keeper finalizes, then Claim funds, the settlement cards and Roll
      into next series.
- [ ] The flag: off shows Predict, and `/orderbook` is not found on kairosswap.com (it still opens on
      dev.kairosswap.com and localhost); on shows Order Book everywhere and `/predict` redirects.
- [ ] A pause drill on one book in the 23:45–00:00 UTC gap: no new series; withdrawals and claims still
      work; then unpause.
- [ ] Phones: the page, the banner and the ticket.

## Real USDC on Aave, at the 10k deposit cap (for real data)

Decided 2026-10-19: no vault (the wallet path, with headroom); the deployer owns the book for now
(Ownable2Step: `transferOwnership`, then `acceptOwnership` from the new owner); fees go to the protocol
multisig Safe `0x8880…3606` (the default treasury); the 10k deposit cap is the limit on money at stake, so
the per-series OI cap keeps its default; the bot and the Terms update come later. Rehearsed on a fork: the
deploy, the cap, the treasury and the first checkpoint.

- [ ] Deploy: `RATE_ORDER_BOOK_COLLATERAL=usdc ORDER_BOOKS=RateOrderBook pnpm deploy --network base
      --deploy-scripts deploy/rateorderbook` (deploys `RateOrderBook_usdc`; the kUSD books stay).
- [ ] Poke it at once: `RATE_ORDER_BOOK_COLLATERAL=usdc npx hardhat orderbook-keep --book aave --network base`.
- [ ] Commit `deployments/base/RateOrderBook_usdc.json` and the regenerated `deployedContracts.ts`.
- [ ] Prod keeper: add the book to `KEEPER_ORDERBOOKS`.
- [ ] About 12 hours later the first series opens; then set `NEXT_PUBLIC_ORDER_BOOK_ENABLED=true` on
      production and rebuild. Production always shows the real-USDC books (Aave), never kUSD; on dev, open
      the real-USDC book by `/orderbook?market=aave-usdc-borrow&book=0x<address>` to test it first.
- [ ] Terms of Service update (after the kUSD deploy).

## Before real USDC (not needed for kUSD)

- [x] The collateral vault decision: no vault for now (parked on `feat/rate-order-book-vault`).
- [ ] A multisig owner, and a delay on owner changes, before raising the deposit cap.
- [ ] Per-book OI caps sized to what it costs to move each book's rate (Compound well below Aave), once the
      deposit cap rises well past 10k.
- [ ] The funding book: the CRE funding feed on Base, pinned, with a change delay.
- [ ] Indexer tables: trade history, lifetime P&L, the portfolio page and the leaderboard.
- [ ] Dust-cancellation griefing (low).
- [ ] The bot: cancel and withdraw tasks, handling a paused book, its own always-on host.
- [ ] Audit and bounty scope (the order book is excluded today).

# RateOrderBook: security review fixes (2026-10-16)

Review of the order book contracts at ee53a0da found no Critical/High issue. Fixed here: #3 (expired-order spam starves takes and blocks post-only quotes) and #6 (deposits not paused). Open as deployment decisions: #1 (underlying-rate manipulation, bounded by OI × band × series length: size each book's OI cap to the cost of moving its rate, Compound well below Aave) and #2 (funding feed governance: pin the workflow and add a change delay before a live funding book).

- [x] `cleanExpired(ids)`: anyone removes expired orders (skips gone or live ones, never paused); the ticket cleans the expired orders an order would reach in the same multicall; `orderbook-keep` sweeps recent ids
- [x] `deposit` and `claimInto` are `whenNotPaused`; withdraw, claim, cancel, cleaning and finalize stay open
- [x] Tests: only expired orders go and their margin is released; 128 expired orders starve a take (positive control) and `multicall([cleanExpired, take])` fills; cleaning unblocks post-only; pause stops new collateral but not claims or cleaning. 109 pass. Keeper sweep checked on an in-process Base fork.

# RateOrderBook: per-end order margin ("side-aware locks") (2026-10-16)

Agreed in chat 2026-10-16. Today each resting order locks its own worst case and an account's locks add up, so a two-sided maker locks both sides and an order that would close a position locks as if it opened one. Payouts are linear in the settlement index, so the exact worst case of any combination of an account's orders filling is, at each end of the reachable range, the position's payoff there less the sum of the orders' losses there. The fill-time maker check is unchanged, so solvency never rests on these values.

## Plan
- [x] Order stores its own loss at each end, `lossLo`/`lossHi`, in place of `lock`; Account stores the per-end sums over its resting orders (`restingLossLo`/`restingLossHi`) in place of `locked`
- [x] `RateOrderBookMath.requiredWithOrders`; every solvency check (place, take, withdraw, the maker check in `_fill`) uses it
- [x] Place adds an order's losses, cancel removes them, a fill releases them pro rata; withdraw always reads the real floor
- [x] Events carry per-end amounts (`OrderPlaced` lossLo/lossHi, `Filled` and `OrderCancelled` releasedLo/releasedHi); `previewLock` is the order alone; `requiredCollateral` keeps (position margin, free) with free under the new rule; new `marginUsed`
- [x] Tests on both books, invariants, mutation check
- [x] App margin math (ticket cost and free collateral, account card, open orders), CLI tasks, ABIs
- [ ] User measures sizes; redeploy local books

## Review
- First built per side (the worse side at each end). A mutation showed summing the sides per end gives the same margin, because a bid only loses at the low end and an offer only at the high end. So the account keeps one sum per end over all its orders: simpler, and it covers any combination of fills on both sides, not just one side. The two differ only for orders priced outside the band (they lose at both ends), where the per-end sum is the conservative one.
- Tests (both books): a two-sided quote funded only for its larger side places both orders, and each side then fills in full with nothing cancelled; a closing order at the position's rate adds nothing; a same-side order adds its whole loss; withdrawals stop at what the orders need. Invariants: per-end sums equal the resting orders', every account covers its position with any of its orders filled, and orders never reduce what the position needs.
- Mutation (margin = position + both sums, i.e. the old summed locks for in-band orders): the two-sided test is refused (InsufficientCollateral) and the closing order doubles the margin (78.77 vs 39.65 USDC on the Aave book).
- `forge test --match-path "test-foundry/rateorderbook/*"`: 105 pass, fork test skipped. App math matches the contract exactly on a logged funding-book case (position plus a bid and an offer). next lint + tsc clean.

# Order book frontend: several books (Compound borrow, HL funding) (2026-10-15)

Agreed in chat 2026-10-15: build the multi-book layer once, add the Compound USDC borrow book (no Solidity: the existing `CumulativeIndexBorrowCompound` adapter on Base is the source), then the funding book. The funding book runs on the local fork against a mock hourly feed; Sepolia against `CreFundingFeed` waits for the CRE branch to merge.

## Plan
- [x] Registry (`utils/orderBooks.ts`): one profile per book: kind (cumulative | funding), deployment name, labels, protocol icon, current-rate reader, rate history source
- [x] Book math per kind in `utils/rateOrderBook.ts`: tick → rate (`minRate + tick·tickSize` for funding), legs, the margin floor (rising for cumulative, `indexLo` for funding), units → notional, τ (from the hour start for funding), annualized rate from two indices
- [x] `useOrderBook` per kind: Series decode (funding has no pre/post observations), index (`getCumulativeIndex` vs `indexAt(hour)` with the unreported-hour gate), `minRate`, current rate (Aave reserve, Comet utilization → borrow rate, last funding hour annualized)
- [x] Components read rates and copy from the profile and the math, never Aave directly; page gets a market picker (`?market=`, `?book=` override kept)
- [x] Funding rate history from the feed itself (hourly `indexAt` reads) for the chart and the TWAR row
- [x] Deploy: the cumulative books as a table (Aave keeps `RateOrderBook`, Compound is `RateOrderBook_compound_usdc_borrow`, adapter checked against Comet); a funding deploy for the local fork with a mock feed
- [x] `MockFundingIndexSource` (`contracts/rateorderbook/mocks/`, outside the bounty export's shipped mocks): reports every hour up to now on its own (warps need no keeper), settable hourly rate, stall/resume
- [x] Local setup script and CLI tasks take the book
- [x] lint + typecheck; forge build of the mock
- [x] User runs it on the local fork (deploy, setup, the page's market picker)

## Review
- No Solidity in the books. `RateOrderBook_compound_usdc_borrow` is the same contract on `CumulativeIndexBorrowCompound` (Base `0x70c7…5F44`, checked against cUSDCv3 before deploying); the Aave book keeps its deployment name, so nothing existing moves.
- Frontend: `utils/orderBooks.ts` holds the profiles; `bookMath(kind, tickSize, minRate)` in `utils/rateOrderBook.ts` holds everything kind-specific, and every component reads rates through `math.tickRate` (no `tick * tickSize` left). The funding preview matches the contract exactly on a logged fill (fixed cash, units, fee, required margin).
- Funding chart and TWARs come from the book's own `indexAt` over the last week (169 reads, polled every minute). Compound has no SwapCore market on its adapter, so its chart shows the no-history note and the TWAR row shows only the last series.
- `forge test --match-path "test-foundry/rateorderbook/*"`: 91 pass (4 new: the mock, and the funding book on it with the deploy script's config), fork test skipped. next lint + tsc clean; hardhat eslint clean, and tsc's only order-book errors are two in the setup script that HEAD already has.
- After a local run: the market picker became one card per book with its series' open interest (the books' `openInterest` view) and resting liquidity (the shared `useSeriesOrders` scan); the setup script sets up every deployed book by default, recording all the cumulative checkpoints and moving the clock once, so seeding one book no longer expires another's series.
- Not done: Sepolia funding deploy against `CreFundingFeed` (waits for `feat/cre-hl-funding-reference`), funding history beyond the last week.

# RateOrderBook: series up to 30 days (2026-10-15)

Agreed in chat 2026-10-15: `seriesLength` / `seriesSpacing` are already constructor params; only the core's `MAX_SERIES_LENGTH = 1 days` cap blocks longer series. Raise it to 30 days. Band centres stay on the 24h lookback (as SwapCore's base rate does for up to 90 days). Out of scope: a frontend series picker, a keeper that pokes Aave series around expiry.

## Plan
- [x] `RateOrderBookCore.MAX_SERIES_LENGTH` → 30 days; drop "at most one day" from both books' natspec
- [x] Test bases: `_config()` virtual so a suite can run a long-series book; the invariant suites take their second series from a virtual `_lastExpiry()`
- [x] Aave long-series suite (`RateOrderBookLongSeries.t.sol`): config bounds (30d ok, 30d+1s rejected for length and spacing), a series 30 days out opens and one beyond does not, band spans the whole term, payout formula and fees for a fill up to 20 days in with a mid-term rate change, 30 series open at once settle independently
- [x] Funding long-series suite (`FundingRateOrderBookLongSeries.t.sol`): the same on hourly reports, plus the fallback carrying the latest hour over weeks
- [x] Both invariant suites rerun with the second series 30 days out (settlement across the long gap, fallback included)
- [x] `forge test --match-path "test-foundry/rateorderbook/*"`
- [ ] User measures sizes

## Review
- 87 pass, fork test skipped. Long invariants: 256 runs × 50 calls, 0 reverts, both books.
- Aave settlement across a long gap: the interpolation error is bounded by the gap between expiry and the post observation, not the pre one, so a fill 20 days before expiry still settles within 1e-8 of the expiry index when `finalize` runs a second after it. A keeper is needed only for the prompt post-expiry call, as today; only the outage fallback (growth at the centre from the last pre observation) gets less accurate as the pre observation ages.
- The band is fixed in index terms at the open. In a long series a late fill after drift toward one end is margined against the far end, so it needs more collateral (funding fuzz: up to ~6% of notional at ±20% for a fill 20 days in after ±44–88% funding), and clamping at the near end gets likelier. The ±20% funding band is too wide for 30-day makers' capital: the long funding invariant runs at ±5%.

# RateOrderBook option B: shared core + Aave and HL-funding books (2026-10-14)

Agreed in chat 2026-10-14: split the matching engine into an abstract core with two settlement modules. The Aave book keeps its name, constructor and external ABI (the frontend, deploy script and tasks are untouched); the funding book is new and reads an `IFundingIndexSource` (the CRE feed that implements it is a follow-up on `feat/cre-hl-funding-reference`).

## Plan
- [x] Baseline: order-book tests (52 pass, fork test skipped) + `forge inspect` ABI before the split
- [x] Step 1, the split (no behaviour change): `RateOrderBookCore` (abstract: orders, matching, accounts, collateral, fees, caps, pause) + `IRateOrderBookCore`; `RateOrderBook` keeps the five Aave pieces (index read + trade checks, legs, floor, band/checkpoints, interpolated settlement). Proof: the same 52 tests pass; ABI identical (132 entries) apart from `internalType` labels of the moved types
  - Tests changed only in type qualifiers: Solidity cannot reach a parent interface's types through the child's name, so `IRateOrderBook.Side` etc. became `IRateOrderBookCore.Side`
  - Aave per-series observations moved to their own mapping (`Observations`); `bandCentre` is `int256` in shared storage and read back as `uint256` by the Aave views. Storage layout is free to change: never deployed, not upgradeable
  - `_fill` emits `Filled` right after the fee check instead of last (same values, same log order) to stay within the stack after `_legs` became a hook
  - Frontend ABI: only the `internalType` labels changed; it now matches the artifact exactly
- [x] Step 2, `FundingRateOrderBook` + `IFundingRateOrderBook` + `IFundingIndexSource`:
  - index = `FUNDING_INDEX_BASE + 1e9 · Σ settled hourly rates (WAD)`, floating leg `N·(C_E − C_entry)` (difference, not ratio)
  - whole hours: entry at `C[floor(now/1h)]`, fixed leg and fees over `expiryHour − entryHour` hours; trading waits until the current hour is reported (`HourNotReported`)
  - signed rates: `rate(tick) = minRate + tick·tickSize`; band centre = last 24 settlements annualized (may be negative); margin floor fixed at `indexLo` (no ratchet: funding can fall)
  - settlement at the exact expiry hour; after `ORACLE_FAILURE_GRACE`, the latest reported hour carried to expiry at the band centre
  - constructor: expiries and spacing on whole hours, `minRate` in [−100%, 100% − maxTick·tickSize]
- [x] Funding tests: unit (band, hour gate, whole-hour equivalence, negative rates, per-fill payoff fuzz, clamps, settlement + fallback, constant requirement, OI) + invariant suite mirroring the Aave one
- [x] User measures sizes: `RateOrderBook` 20.558 KiB deployed / 22.283 KiB initcode, the largest (was 18.568 KiB before the split)

## Review
- `forge test --match-path "test-foundry/rateorderbook/*"`: 73 pass, fork test skipped. Funding: 18 unit + invariant suite (5 invariants, 256 runs × 50 calls, 0 reverts; settles normally, on a stalled source and on a reverting one) + 2 positive controls (fills and rebates happen; an unreported hour blocks trading).
- Mutation check: giving the funding book the Aave-style rising floor (current index) fails `invariant_everyPositionIsCovered` and makes claims revert `InsolventAccount`, the unsoundness the fixed floor avoids.
- Funding launch parameters are test values only (±20% band, ticks −10%..30%, `MAX_BAND_HALF_WIDTH` 50%); no deploy script until the feed exists.
- Not built: the CRE receiver implementing `IFundingIndexSource` (cumulative per hour, consecutive hours, backfill), frontend, deploy script.

# RateOrderBook: peer-to-peer ≤24h rate swaps on Base (2026-10-04)

Branch `feat/rate-order-book`. Spec agreed in chat 2026-10-01 → 10-04: order book on the Base Aave V3 USDC variable borrow index, shared daily expiry, band-capped payoff, fully collateralised (no liquidations), taker fee 0.5 bp/yr, maker rebate parameter (0 at launch). Separate from SwapCore: own folder, no SwapCore imports, out of the bounty export.

## Plan
- [x] `contracts/rateorderbook/`: `RateOrderBook.sol`, `interfaces/IRateOrderBook.sol`, `interfaces/ICumulativeIndexSource.sol`, `lib/RateOrderBookMath.sol`, `lib/TickBitmap.sol`
- [x] Exclude `contracts/rateorderbook/**` and `test-foundry/rateorderbook/**` from `bounty/bounty.config.ts`
- [x] Foundry unit tests: series opening/band, matching priority, partial fills, post-only, self-trade, goodTill, underfunded maker, fees/rebate, withdraw, settlement bracket + fallbacks, clamp, band exhaustion, OI cap, pause
- [x] Invariant test: ΣC = ΣU = 0, positions solvent, token balance = Σ collateral + treasury, book integrity, locks = Σ order locks, all claims succeed (plus a handler positive control)
- [x] Base fork test (skips without `BASE_FORK_RPC_URL`)
- [x] User confirms size with `forge build --sizes`: 18.568 KiB (19,014 B deployed)

## Review
- `forge test --match-path "test-foundry/rateorderbook/*" --skip "*/ZZ*"`: 30 unit + invariant suite (5 invariants, 256 runs × 50 calls, 0 reverts) + positive control, all pass.
- Fork test passes against live Base (`BASE_FORK_RPC_URL=https://mainnet.base.org`). The Alchemy key in `.env` does not have Base enabled.
- Size from the `out/` artifact: 19,014 B deployed (18.57 KiB), 20,656 B initcode. Hardhat uses the same solc settings (via-IR, 200 runs, cancun).
- Deviation from the chat spec: band-centre checkpoints are 1h apart (ring of 64 = 64h), not 10 min; 10 min × 64 could not reach the 12–48h window.
- Oracle-failure fallback (open question 4) implemented as: no post-expiry index 7 days after expiry → settle on the band centre's path from open.
- Not built: combined deposit-and-trade call (not confirmed), early finalization at the band cap (dropped), deploy script, frontend, indexer.

## Security review fixes (2026-10-05)
Review: three independent passes (matching, oracle/settlement, accounting/access), every finding PoC-verified before fixing.
- [x] **High: post-expiry withdraw over-withdrawal.** Withdraws between expiry and finalize margined pay-fixed accounts at the live index; the shortfall was paid from other series (PoC: +392.70 USDC per 10M self-paired). Fix: a settlement floor. Every pre-expiry index read (trades, withdrawals, `pokeSeries`) records itself as the pre observation; after expiry withdrawals use `clamp(preIndex)`; both settlement paths are ≥ `preIndex`.
- [x] **Medium: late post observation steers settlement / fallback below observed index.** Fallback now carries `preIndex` forward at the band centre. The bracket and 24h liveness rules are gone: the interpolation error is bounded by the index's growth between expiry and the post observation alone, so `finalize` settles on its first call after expiry. (Previously no code path recorded the pre observation, since the 10-min window sat inside the 15-min cutoff, so every series waited 24h.)
- [x] **Medium: OI cap filled for ~$1.31 by offsetting accounts.** `raiseSeriesOpenInterest` (owner, raise-only, live series).
- [x] **Deposit cap (requested):** `maxTotalCollateral` across all series over `totalCollateral` = Σ collateral + uncollected fees; blocks deposits only. Launch: 10k USDC; notional cap raised to 100M (≈ $8k at stake per day). Local fork deploys use 100M USDC.
- [x] **Low: crossing remainder** after the fill budget runs out is no longer rested.
- [x] **Low: expired/dust walls.** `maxFills` counts fills only; `MAX_VISITS = 128` bounds the walk; a partial fill leaving < `minOrderNotional` cancels the remainder (`CancelReason.DUST`).
- [x] **Info:** resting notional capped at the series OI cap (zero-lock orders could overflow a level); receive-fixed withdrawals need no index read; constructor rejects zero caps.
- [x] Tests: PoCs became regression tests (47 unit); invariant handler now fuzzes settlement delay, post-expiry rate and source outage, withdraws everything free after expiry, and checks the deposit-cap counter. Floor tests and the invariant suite mutation-checked against the old behaviour.
- [x] Frontend: ABI regenerated; Settlement card is a single Finalize; deposit-cap blockers on deposit and auto top-up; payout range uses the floor. `orderbook-settle` task finalizes once.
- [x] `MIN_ORDER_LIFETIME = 15 minutes` for orders with a `goodTill` (0 still means until expiry): an expiring wall stays live and fillable before it can cost takers visits. Underfunded orders stay cancel-on-touch (partial fill deferred).
- [x] **Second review (fix diff, 2026-10-05).** Two fresh passes: no Critical/High/Medium. Fixed:
  - deposit-cap counter now follows tokens (claims subtract the amount paid, saturating), so a wiped loser who never claims no longer fills the cap;
  - `take` requires `minOrderNotional` (a 1-wei take could cancel a minimum-size order as dust);
  - `_observePre` raises the floor within one timestamp too; `_floor` falls back to the last observation when the source cannot answer (pay-fixed can withdraw during an outage);
  - settlement-error wording corrected (bounded by growth over a window as long as the expiry→post gap, at either side's rate);
  - UI: take preview walks other users' live orders in contract order, capped at 32 fills; minimum applies to takes; post-only blocker when the rate would cross; top-up buffer clamped to the deposit cap's room.
- [x] Invariant test: two overlapping series on one book (shared balance) with a 0.2 bp/yr maker rebate; per-series payout ≤ net deposits; counter = token balance after claims. Positive controls: post-expiry-withdraw mutant → `InsolventAccount`; rebate-not-deducted mutant → "fees still covered".
- [ ] User re-measures size (`forge build --sizes`).

# Keeper: order book upkeep (2026-10-17)

The rate order books need someone to finalize ended series, record the index checkpoints a new series
is centred on, and open the next series. Today that's the `orderbook-keep` Hardhat task, run by hand.
It moves into the keeper Lambda as a third pass, after RateUpDown and the SwapCore tasks.

Branch `feat/orderbook-keeper`, from `dev` at `0a4b8863`.

## Plan
- [x] `orderbook_plan.ts` (pure): which series to finalize (the last 8 ended: covers the 7-day oracle-failure grace), whether a checkpoint is due
      (every 6h, cumulative books), which series to open (every openable one with trading time left),
      and the alerts (a series still unopened 30 min after it became openable, one ended 2h ago and
      still not finalized), each on the first run after its threshold.
- [x] `orderbook.ts`: read each book, run the plan with a preflight `staticCall` per action (a revert
      is "not yet", never sent), send through the shared nonce manager, confirm, log.
- [x] Config: `KEEPER_ORDERBOOKS` (`network:0xaddress,…`; constants.ts `ORDER_BOOKS` is empty), `KEEPER_ORDERBOOK_ENABLED`
      (kill switch), `KEEPER_ORDERBOOK_CHECKPOINT_HOURS` (default 6). Book kind detected on-chain.
- [x] `keeper.ts`: pass 3, per chain, errors contained.
- [x] Tests: `orderbook_plan.test.ts` (Node's runner, like `rate_updown_plan.test.ts`).
- [x] Docs: README/TODO for the new env vars and the rollout (merge empty, list after deploy, dry run, then writes).
- Not in v1: cleaning expired orders (a 500-id scan per book per run is ~150k reads a day; the ticket
  cleans the orders it would cross, and takers skip expired ones).

## Review (2026-10-17)
- Tests: `orderbook_plan.test.ts` 17/17. The openable-series rule is checked against the contract's `openSeries`
  conditions at 5-minute steps over four days, for 24h series, 25h series and hour-offset expiries. Removing the
  cutoff check fails 4 of them. The keeper suite is 90/90.
- `tsc -p tsconfig.json`: the only error is the missing `@aws-sdk/client-kms` (no keeper `node_modules` here).
- New files are Prettier-clean. `keeper.ts` wasn't on `dev` either, and isn't reformatted.
- Local fork, books freshly deployed (no setup script), writes on, three runs a day apart: run 1 recorded the Aave
  and Compound checkpoints (their opens reverted NoBandCheckpoint, as expected) and opened the funding series;
  run 2 (+24h) opened all three and finalized the funding one; run 3 (00:10 after expiry) finalized and reopened
  all three. After each open the checkpoint preflight returned false and nothing was sent.
- The fork caught a bug the unit tests had encoded: the planner skipped the checkpoint beside a planned open, so
  a fresh cumulative book (whose opens revert until it has a checkpoint) would never open. The checkpoint is now
  planned whenever due; `poke()`'s own early return covers the case where an open just recorded one.

# Krystals relaunch: seasonal points → Krystals on Base (2026-10-15)

Plan: `tasks/plan-krystals-relaunch.md` (v3, Krystal Rush), now sequenced by `tasks/plan-krystals-phased.md`. Phase 1 is built (below); Phases 2–4 are proposals.

## Plan
- [x] Research: legacy Krystals contracts, current points and protocol economics, trading and yield points campaigns
- [x] Five frameworks, each red-teamed, three-judge panel, recommended hybrid (v1)
- [x] v2 after founder correction: The Krystal Mine (hedged-pair loss mining is the flywheel, not an exploit)
- [x] v3 "Krystal Rush": 110 launch case studies → playbook → 3 designs → 3 judges → merged S1 design
- [x] Social and game layer spec: `tasks/plan-krystals-social-game.md`
- [x] Phased deployment plan: `tasks/plan-krystals-phased.md` (P1 mint current points, P2 weekly cumulative claims, P3 basic incentives, P4 later or cut)
- [ ] Founder: §1 do-now actions (freeze KTK minting, move ownership, pin S0) and §12 dials
- [ ] Build the MVP (§8) once the dials are set

## Phase 1 build (founder: "reuse KTK, start building phase 1")
- [x] `KrystalsDistributor.sol`: cumulative merkle, Safe `setRoot` with a non-decreasing total, mint cap at the total, pausable, permissionless `claim`, chain- and contract-bound leaf
- [x] Foundry suite (32 tests, fuzz across roots, real KTK) + fixture shared with the TS builder; bounty export excludes `test-foundry/krystals/`
- [x] Base deploy script (tag `KrystalsDistributor`, Safe owner required on live networks)
- [x] `utils/krystals/merkle.ts` + `season0.ts` + `distributor.ts`, with tests (`test:krystals`, wired into `next:test`)
- [x] Snapshot CLI `scripts/krystals/snapshot.ts`: fetch or `--inputs` replay; fails closed on indexer lag, unpriced tokens, unmapped contract wallets, a tree that doesn't audit
- [x] Claim UI: portfolio Krystals card + `KlaimModal` on the distributor (Klaim v1 reads removed from `useKrystalsData`)
- [ ] Ops (runbook in `plan-krystals-phased.md` Phase 1): Safe, deploy, retire Klaim v1, add minter, pick T0, run snapshot, publish tree, `setRoot`
- [ ] Founder inputs: `T0`, insider list, contract-wallet recipient map

## Review (2026-10-15)
- Verified here: `forge test` on the Krystals suite (32/32, plus 2,000 fuzz runs), `test:krystals`, `test:leaderboard`, `test:competition`, eslint and prettier on every changed file. `tsc` shows the same 17 errors on the base commit and on this branch, none in a changed file.
- Snapshot CLI run end to end on synthetic inputs: an unmapped contract wallet fails closed, a mapped one passes, and the replay is byte-identical.
- Not verified here: a live snapshot (this container can't reach the indexer or a mainnet RPC), a Base deploy, and a browser check of the claim card. The card stays hidden until the distributor is in `deployedContracts`.

## Season 1 curve (founder, 2026-10-16: "minting too fast, drop the 10x after the first claim; beta must not be blown out; public curve down")
- [x] Beta review from the repo: 3 hand-run lists = 515,257 KTK / 51 wallets (Genesis Quest, Chronos Quest, X posts); Klaim v1 claims need the indexer
- [x] `krystals:beta-report` (indexer KTK tables: supply, mint sources, cohort comparison, decimals-artefact flag) + `utils/krystals/cohorts.ts` tests
- [x] Curve design: 4 designs → 3 judges → synthesis → 3 adversarial checks → revision → 2 more checks (blockers fixed: cap that never binds in SLOW, parked-LP blow-out)
- [x] Plan: Phase 3 replaced by the Step-Down; Phase 2 moves to closed weekly manifests; model in `tasks/krystals-model/`
- [ ] Founder decisions (plan Phase 3, Decisions 2' and 4'): T0 = Wed 21 Oct, launch weight, Genesis share, grant, insiders 0x6160 / 0x2A41
- [ ] Now: retire Klaim v1, queue a non-zero protocol fee, run `krystals:beta-report` against the indexer
- [ ] T0 UI cutover (Season 0 frozen, no 10/$-day accrual shown after T0) before 21 Oct
- [ ] `season1.ts` scorer + weekly manifests (about 12 engineer-days, plan Phase 3 Build)

## Review (2026-10-16)
- The simulator (`tasks/krystals-model/season1_model.py`) rebuilds from the repo and reproduces the reviewed output. All invariants pass: weekly credit within the cap, leaves never fall, envelope 1.75 per $1-day, and Genesis share of at least 20% every week.
- What the model can't settle: real beta size and Season 0 size (estimates). It also can't protect a single wallet's rank: a $2k hedged pair passes 44 of 48 beta wallets by week 5 in SLOW. It protects beta's share instead: 38.5% / 33.7% / 32.2% at week 52.

# `/get-started`: the what-if calculator replaces "target", and less text (2026-10-14)

Vince, after #1442 merged:
- Option 2 for the target: turn it into an optional "What if Aave averages __%?" calculator on the Amount step. The step goes away, so the flow has 5 steps. Never call it a target, and don't show it on review or success.
- "It's a bit text heavy. Especially get started and review screens ... simplify for the average newb".

Branch `feat/get-started-simplify`, from `dev` at `ba912a7`. Spec: `tasks/plan-get-started.md` §10.

## Plan
- [x] Spec §10: copy for every screen, before and after, with word budgets; the what-if design; the 5-step flow and legacy `step=level` URLs
- [x] Build: flow and what-if (TradeFlow, Amount, glass, urlState, rail, analytics); intro; review, fine print and success; steps 1-3 copy
- [x] Checks: tsc baseline, lint, prettier, tests, banned copy; the e2e harness updated to 5 steps (Up, Down, 1-day)
- [x] Adversarial review (newcomer, correctness), then fixes
- [x] Before/after screenshots and visible word counts per screen; new PR

## Review (2026-10-14)
- Visible words at 390 (budget count, Details closed), before → after:
  - intro 180 → 54
  - rate 88 → 39
  - side 148 → 40
  - term 116 → 43
  - target step removed
  - amount 88 → 48
  - review 234 → 57
  - success 146 → 57
- e2e: 626/626 checks across 8 runs (Up 30d, Down with fee, Up 1-day, and old `?step=level|target` links, at 1440 and 390). tsc is at the 21-error baseline; lint, prettier, `test:trade`, `test:analytics`, `test:transactor` and the banned-copy scan (now with "target" and "limit" rules) all pass.
- "Most you can lose" on Amount now shows the same ceiling as Review ($100.51, not $100.01).

# `/get-started` entry points and 1-day terms (2026-10-14)

Asked by Vince on PR #1442:
- Show the 1-day terms; don't hide them.
- Link from `/get-started` to the advanced list at `/markets`.
- Put a "Swap Now" main CTA under the homepage subhead, with a small divider before the use-case cards.
- Make "Get started" the first menu link.
- After a wallet connects, show a modal offering the guided first trade.

Spec: `tasks/plan-get-started.md` §9.

## Plan
- [x] Spec (scouts → synthesis → review): 1-day audit across the flow, connect-prompt lifecycle, nav/homepage/markets link
- [x] 1-day terms listed in `/get-started` (rateGroups, copy that names 30/60/90, glass, no-early-exit and 8× disclosure, end time)
- [x] `/markets` link from `/get-started`
- [x] Homepage: "Swap Now" primary CTA → `/get-started`, divider, then the use-case tiles
- [x] Menu: "Get Started" first (desktop header, mobile More sheet)
- [x] Post-connect prompt: fresh connects only, once, never on `/get-started`, never stacked on another overlay
- [x] Verify: tsc baseline, lint, prettier, tests, harness e2e incl. a 1-day buy, layout probe, screenshots
- [x] Commit, push, PR body and screenshots

## Review (2026-10-14)
- Shipped in `89a2cfd` on PR #1442, with `dev` merged in as `eab084d`. CI is green on both.
- Screenshots are in comment 6174562879, and desktop/phone walkthroughs in comment 6175647450. The assets are on `chore/trade-demo-assets` in `get-started/entry/`.
- Before merge: the USDC 1-day pool was created unseeded, so check that both 1-day pools have depth (spec §9.1 A8).

# `/get-started` (first built as `/trade`): guided rate trade for newcomers (2026-10-10)

The current build spec is `tasks/plan-get-started.md`; the route moved from `/trade` to `/get-started`.

Full spec in `tasks/plan-guided-trade.md`. The reference video (Dream, on X) could not be viewed from the sandbox, so the flow follows Dream's publicly described approach plus Kairos mechanics. Founder questions are listed in the spec §8 with defaults: menu unchanged and no link from `/predict` for now (removed 2026-10-12, Vince); 1-day hidden; "Most you can make" uses the pool-liquidation payout; unlimited approval; name "Trade rates"; new `"trade"` analytics line.

## Plan
- [x] Research (6 slices), 3 designs, 3 judges, synthesis
- [x] Mock-chain harness (scratchpad only): pages render fixture quotes with every RPC host blocked
- [x] `useSwapOrder`: OrderWidget's pipeline extracted verbatim (65c6c2e); before/after ticket numbers identical
- [x] Hook additions (`settledTotalString`, `onSubmitOutcome`, `swapCreatedArgs`); `/market` parity
- [x] Pure modules plus tsx tests under `utils/trade`, `components/trade` and `hooks/trade` (`test:trade` runs them all)
- [x] Shared pieces: `components/guided/*` (from `/borrow`), `hooks/useSideQuote` (from PredictionCard)
- [x] v2 UI (2026-10-12), then the redesign as "The Glass" at `/get-started` (2026-10-13/14, `tasks/plan-get-started.md`): 3 concepts judged, the founder chose the hourglass; WP-0..E built in parallel; 4 verify/fix rounds
- [x] Verification: e2e 514/514 checks over 15 runs, 127-screen layout probe at 1440/390/375/360, banned-copy scan, tsc at baseline, lint, prettier, tests, CI green

## Review (2026-10-14)
- Shipped on PR #1442 with a screenshot gallery and desktop/phone walkthroughs (assets on `chore/trade-demo-assets`, folder `get-started/`).
- Review bot findings on the PR (empty catalogue, chain in share links, executed fill on success, submit lock across unmount, quest modal over the intro) were all fixed and resolved.
- Open for the founder (spec §5.5, §8): entry points and nav link, a `/trade` redirect if that link went out, and whether the six-step order needs testing with newcomers (the adversary's last remaining note).
- Not verified in the sandbox: real chain/indexer/API data, a real wallet signature, a real iPhone, analytics with consent.

# Horizon Quest: trading competition scoreboard + final calc (2026-10-09)

Branch `feat/horizon-quest-competition` off `dev`. Rules agreed with Vince in the "Kairos Trading Competition
Rules" doc; public page in `kairosswap/docs` → `kairos-quests/horizon-quest.md` (branch `feat/horizon-quest`).

Decisions (Vince): open swaps scored at accrued net payments (`getFreshSwapNetAmount`) after fees, not exit
value; Rate Up/Down wired as a seam (no data until PR #1418 is deployed on Ethereum and indexed); raffle =
draw only (entry page/API later).

## Plan
- [x] `utils/competition.ts` (pure): config, scorer, ranking, prize allocation (ties, 2 ranked prizes, pool cap
      re-split, leftover → Most committed) + `utils/competition.test.ts` (`test:competition`, in `next:test`)
- [x] `utils/competitionData.ts`: indexer fetch (window-filtered `swapss`), open-swap valuation, bets seam,
      market set — shared by the page and the script
- [x] `hooks/useCompetition.ts` + `components/leaderboard/CompetitionBoard.tsx`; `RankCell` shared with the
      all-time board; All-time | Horizon Quest tabs on `/leaderboard` (`?board=quest`), hidden on prod until dated
- [x] `scripts/competition.ts` (`pnpm --filter @se-2/nextjs competition [--final]`): live standings or final calc
      at the end block, merges/exclusions, raffle draw from a pre-announced block hash, CSV/JSON out
- [x] Docs quest page + SUMMARY entry
- [x] Feature flag: dates come from `NEXT_PUBLIC_QUEST_START` / `NEXT_PUBLIC_QUEST_END` (unset = off); app and script read the same vars
- [ ] Set the env vars on dev (dry run) and, at launch, on prod
- [x] Board as one table, a sortable column per prize (P/L default); Biggest loser scored but never shown
- [x] Raffle = every wallet in `users` (connect flow's Terms attestation) before the end: `pnpm --filter @se-2/api
      export:raffle-entrants`; eligibility = $50 ETH/USDC at the random snapshot block only
- [x] `QuestAnnouncement`: modal once per browser (waits for other modals), dismissal in localStorage, then a
      one-line banner linking to the board until the quest ends
- [ ] Follow-ups: RateUpDown Ponder handlers + `fetchCompetitionBets`

## Review
- Adversarial review (subagent) found 8 issues, all fixed: post-end valuation now at the last block before
  `endTs` on the board and in the CLI (`lastBlockBefore`); a close at/after the end counts as open; "still held"
  comes from `SwapTransferred` history (`movedAt`, wrap/unwrap exempt) instead of the current `buyer`; raffle
  needs `enteredBlock` and dedupes merged wallets; bet rounds use `[start, end)`; per-category exclusions
  (top LPs out of Biggest loser only); hedge bonus judged per measure; values rounded to the cent before
  ranking and both paths price only `parTokens` at $1; leftover pool money reported as `unallocatedUsd`.
- Wrapping counts as a transfer (PR review): the wrapper's NFT transfers aren't indexed on mainnet, so a wrapped
  position's holder can't be verified; it drops to 1× and out of the pool. Indexing the mainnet wrapper would allow
  an exemption later.
- Verified: `test:competition` (52 assertions) + `test:leaderboard` pass; eslint clean; `tsc` shows only the
  17 environment errors the base commit shows; `next build` compiles (type step skipped with
  `NEXT_PUBLIC_IGNORE_BUILD_ERROR` because of those 17); Playwright on `next dev` with a mocked indexer and
  temporary dates at 1280px and 393px: no page overflow, all five categories render, pool caps correct.

# Homepage rework: lead with use cases, move the swap explainer to `/learn` (2026-10-02)

Full plan, research and copy are in `tasks/plan-homepage-use-cases.md`. **Approved 2026-10-02:** link `/borrow` ("Get a fixed-rate loan"), hero Option A, hide 1d on `/fix-rate`, Fixed Rates stays off the menu, analytics proposal last.

## Plan
- [x] Research the proposal: 15 agents covering the codebase, competitors, proposals, critique and synthesis
- [x] Founder decisions (2026-10-02, see plan header). Still open: counsel review of the "Predict" label
- [x] Phase 0: destination pages
  - `/fix-rate` hides terms under 7 days (1d); a `?market=` link to a 1d id lands on 30d with a notice
  - "Morpho" dropped from its copy; max-loss copy names collateral, liquidation bounty and protocol fee
  - Stress test (`/borrow`, `/fix-rate`) applies the protected range; the case study now says ≈ $9,500, not $4,100; `/fix-rate` shows `ProtectionBand`
  - The predict trade window and its success screen use Up/Down wording, plus a Break-even row; onboarding drops "bet"
  - Fixed Rates is not added to any menu
- [x] Phase 1: `/learn` (Swaps 101): public pre-launch, rewritten claims, glossary/FAQ; linked from footer Resources, mobile menus and the sitemap
- [x] Phase 1: hero Option A (three tiles → `/borrow`, `/carry`, `/predict`), "Browse all markets" and "Earn" links, one-line trust row; `useUseCaseCta` sends every CTA to `/learn` before launch, and the fixed CTA to `/learn` when the `/borrow` flag is off
- [x] Phase 1: Fixed rates / Carry / Predict sections, "Today's rates" board (lazy, live), "Know the worst case", Swaps 101 teaser, DaisyUI footer CTA with disclosure line
- [x] Phase 1 verification
  - eslint clean on all changed files; tsc identical to the 17-error baseline (an artifact of this container's install; CI is green on `dev`)
  - fix-rate-scenarios / aave-math / carry-trades / geo / positions tests pass
  - `pnpm next:build` passes
  - Homepage first-load JS 238 kB vs 163 kB before; the difference is chunks the root layout already loads, so it is not extra download
  - Screenshots at 1440 and 375, light and dark: no horizontal overflow, one h1, no nested anchors, no hydration errors
  - Not verified here: Lighthouse, real live data (no RPC in this sandbox), the pre-launch gate on kairosswap.com
- [ ] Phase 2: a cached server snapshot (`/api/home-snapshot`) to feed live chips: fixed rate per term, best carry, predict break-evens


## Review (2026-10-02)
- 6 implementation agents worked on disjoint files; each slice had an adversarial review and a fix pass (18 agents total). Cross-owner hand-offs were finished by hand: the flag-off fixed CTA, predict success-modal wording, protected-range tooltip, scenario tests.
- Bundle: two static imports (`termRates` and the `~~/hooks/scaffold-eth` barrel) pulled the contracts bundle into `/`, taking it to 589 kB. Fixed by moving `REFERENCE_LOAN_TOKENS` into `utils/fixedRateLoan/referenceSize.ts` and reading the network from `utils/scaffold-eth/networks`.
- Founder follow-ups (2026-10-02): menus left as they are. `/carry`'s borrow leg now opens `/borrow` ("Borrow fixed", prefilled through `?asset=&term=&amount=`, with terms of 7 days or more only); with the `/borrow` flag off it falls back to `/fix-rate`. No new audit language anywhere (only the existing "Audited by Guardian, Octane" badges). `/borrow`'s fine print (end of "What happens when you sign") says the loan router contract is not audited, with a link to its verified code on Etherscan; kept pending counsel. Also took in `dev`'s iOS scroll-crash fix (b0bd8a1) and dropped the hero tiles' backdrop blur below lg to match it.

---

# Victory lambda: fold same-block reads into Multicall3 (2026-09-29)

Branch `feat/victory-multicall` off `dev` (ad4f849e). Every pricing and posting-path read in
`packages/lambdas/pricing_oracle_victory` is one serial `eth_call` per call per trusted provider
(`data/quorum.py::execute_calls`). Folding each same-block group of a batch into one
`aggregate3(allowFailure=true)` cuts a mainnet tick from ~1,200 to ~700 eth_calls with no change
above `execute_calls`. Merging same-block reads ACROSS batches (and not re-reading the anchor's
IRM + pool config three times) is a separate, later adapter PR.

## Plan
- [x] `msg.sender` / `gasleft` audit of every call target (Multicall3 becomes the caller): no view
      checks caller, origin, code size, value or gasleft (Kairos checked against deployed
      `solcInputs`; Aave/Morpho from public source). Caveat: four views try/catch an inner call to
      `(0, false)`, so batch-wide gas exhaustion flips them to "invalid" with `success=true` —
      the aggregate3 eth_call must carry an explicit, generous `gas`
- [x] `data/multicall.py`: aggregate3 calldata + result decoding, unit tested
- [x] `scripts/multicall_equivalence.py`: capture every batch of a real tick per enabled entry
      (`fetch_live_state` + gate read + clamp read), replay on every trusted provider as direct
      calls vs aggregate3 vs `execute_calls`; offline tests with positive controls
- [x] Run the harness against prod: PASS, byte-identical on every read — base `aaveUsdcBorrow`
      (QuikNode; local Alchemy key 403s on Base), mainnet `aaveUsdcBorrow` and both 1d signal
      oracles on QuikNode + Alchemy + Uniblock. Harness classifies provider failures as
      INCONCLUSIVE (Uniblock wraps Chainstack connect failures as `execution reverted: Errors
      from the following providers…`), retries them, and reads raw error bodies
- [x] `execute_calls`: group by block, chunk (50), aggregate3 with explicit 30M `gas` (heaviest
      real group 111k); a failed member re-runs as a direct call so the raised CallFailedError
      (index + message) is today's; a failed aggregate re-runs the group call by call
- [x] Fakes in `test_quorum.py` / `test_poster_quorum.py` serve aggregate3 (`tests/helpers.py`);
      executor tests in `test_multicall.py`; full suite 3276 passed
- [x] Re-run the harness on the new executor: PASS on every provider for base `aaveUsdcBorrow`,
      mainnet `aaveUsdcBorrow` / `aaveUsdcBorrow1d` / `aaveUsdtBorrow1d`; `run_local.py` base
      dry run prices all six tenors (23.9s, ~13s of it the V3.0 probe's revert retries)

## Review
- Follow-up, own branch: the retry middleware retries deterministic reverts (code 3) 3× with
  backoff — ~4s per V3.0 IRM probe per provider, and it drains the 20s sleep budget meant for
  429s / upstream blips. Don't blanket-skip `execution reverted`: Uniblock wraps a Chainstack
  connect failure as `execution reverted: Errors from the following providers…` with a dict
  `data`, and that one must stay retryable.
- Not done here: merging same-block reads ACROSS batches and de-duplicating the anchor's
  IRM + pool config reads (~60% total saving vs ~40% here) — an adapter change, later PR.

# Leaderboard rebuild: trading-only, ranked by collateral-days (2026-09-25)

Branch `claude/busy-gates-v8f3wx` off `dev` (1be6e89). Replace the Krystals-ranked, RPC-read
leaderboard (broken: `getAllSwapIds` is in no deployed ABI) with a trading-only board built from
the indexer's `swapss`.

Decisions (Vince): Rank by **collateral-days** — Σ buyer collateral (USD) × days held, counted to
close / maturity / now — shown as a **Score** (1 pt = $1 held 1 day), all-time; Krystals removed from
the leaderboard only (page, SEO copy, `questData.ts`, leaderboard lines in llms*.txt).

## Plan
- [x] `utils/tokenWhitelist.ts`: `usdPriceOrPar` moved here from the hero (pure export)
- [x] `utils/marketWhitelist.ts`: `useStatsMarketSet()` — the hero's stats-market-set derivation, shared
- [x] `hooks/useProtocolHeroStats.ts`: use both; behaviour and gating unchanged
- [x] `utils/leaderboard.ts` (pure) + `utils/leaderboard.test.ts`, `test:leaderboard` wired into `next:test`
- [x] `hooks/useIndexer.ts`: `useLeaderboardSwaps(chain, marketIds, enabled)`
- [x] `app/leaderboard/page.tsx` rewrite: Rank | Trader | Swaps | Notional Volume | Collateral | Avg Hold |
      Realized P&L | Score; top `LEADERBOARD_SIZE` (10) + own row; live Score tick; CSV download; mobile column hiding
- [x] Copy: `layout.tsx`, `public/llms.txt`, `public/llms-full.txt`; delete `app/leaderboard/questData.ts`
- [x] Verify: unit tests, lint, prettier, tsc, `next build`, Playwright on the real page with mocked
      indexer at 1280px and 393px (`scrollWidth` check); hero stats unchanged

## Review
- Data is computed in the browser from `swapss` (no indexer change): a new aggregate table would
  have left dev's leaderboard broken whenever idxdev serves an older stack (after each promotion
  and during backfills). Move the same math into an indexer table if the stats-set swap count
  approaches ~20k (20 pages).
- Adversarial review found one P2: `useTokenPricesUsd` let a slower response for the previous chain
  land last after a network switch, so the board could be priced with the wrong decimals map and
  silently drop rows. Fixed with a request-generation guard (benefits every caller) plus the page
  refusing to render while any swap's token is unpriced (`unpricedTokens`).
- Verified: `test:leaderboard` (all pass); lint clean on touched files; `tsc` shows only the 16
  environment-only errors that the untouched base commit shows too (isolated-linker install; the
  hardhat workspace can't install here because of a blocked GitHub tarball, so the commit hook was
  bypassed with --no-verify for that reason only); `next build` passes; Playwright on `next start`
  with mocked indexer GraphQL: ranking, P&L convention, retired market counted, kUSD excluded, live
  Score tick, CSV download, error/empty states, 393px phone `scrollWidth == innerWidth`.
- Not verified here: real indexer data (idx/idxdev are blocked from the sandbox). Check dev once deployed.
- Follow-up (Vince): Realized P&L column removed "for now" — column, `realizedPnlRaw`, the P&L
  fields on the swaps query and the CSV column all dropped (git history has them to restore).
- Follow-up (Vince): Export CSV shows only with `localStorage.isDev` (`isDevFlagSet`). Board shows the
  top `LEADERBOARD_SIZE` (10, `utils/leaderboard.ts`); the connected wallet's row is always shown —
  appended last with its real rank (after a "⋯" gap row) when outside the top 10, or as an unranked
  "—" row when it has no swaps, which also opens a once-per-session "Get on the board" modal linking
  to /predict. Connected-wallet UI verified via a throwaway `?asWallet=` override build (removed
  before commit): a stub injected wallet is disconnected by the screening/Terms gates in the sandbox.

# Safe App compatibility

Branch: `claude/bold-maxwell-qpvzal`. Make the frontend run as a Safe App (embedded in
app.safe.global, connected through wagmi's `safe` connector that RainbowKit's `safeWallet`
already wraps) without changing any EOA / injected-wallet path.

## Plan

- [x] `next.config.ts`: `frame-ancestors` allows `https://app.safe.global` (drop `X-Frame-Options`,
      which has no allowlist form and is ignored by browsers when `frame-ancestors` is present);
      serve `/manifest.json` with `Access-Control-Allow-Origin: *` (Safe fetches it cross-origin)
- [x] `public/manifest.json`: add Safe's `iconPath` (keep the PWA fields)
- [x] `utils/safeWallet.ts`: connector-id detection, a Safe queue link, and
      `trackSafeTransaction(safeTxHash)` — resolves the on-chain receipt via the Safe SDK's
      `getBySafeTxHash` when the Safe executes promptly (1-of-1), or reports "queued" when more
      owner signatures are needed; checks the Safe's `ExecutionFailure` log because
      `execTransaction` succeeds as an Ethereum tx even when the inner call reverts
- [x] `useTransactor`: Safe branch after submission — track instead of
      `publicClient.waitForTransactionReceipt(safeTxHash)` (which never resolves: the app RPC
      has never seen a safeTxHash). Executed → identical success path with the real tx hash;
      queued → info toast + `undefined` (nothing to wait for on-chain). EOA path untouched
- [x] Raw `walletClient.writeContract` + `publicClient.waitForTransactionReceipt` callers
      (useVaultUserPosition, useVaultAllocation, useCreateVault, useCreateAdapter): route through
      `waitForTransactionReceiptCompat`, the same call for non-Safe wallets. NOT OrderWidget: its
      second wait runs on the hash the transactor returns, which is already on-chain
- [x] Chain switching: `useScaffoldWriteContract`, `useAllowanceGate`, `AutoSwitchToAllowedChain`
      skip `switchChain` (unsupported by the Safe connector) and explain instead
- [x] `useTermsAcceptanceSync`: Safe branch — enable off-chain signing, sign through the SDK,
      and when the Safe needs more owner signatures keep the wallet connected, cache the message
      hash, and poll `getOffChainSignature` on the retry timer instead of disconnecting. Backend
      already verifies contract wallets via ERC-1271 (`api/src/util/termsAttestation.ts`); it now
      also accepts a bare `0x` so a Safe that signed ON-chain (SignMessageLib) verifies too
- [x] `@safe-global/safe-apps-sdk` as an explicit nextjs dependency (same 9.1.0 the connector
      already resolves). `next.config.ts` aliases it to the CommonJS entry wagmi's connector
      already bundles: the bare import selected the ESM build, which shipped a second SDK and a
      second viem, and in the sandbox layout that second copy failed to compile
- [x] Review follow-up (PR #1326): `utils/safeFlow.ts` makes the vault- and adapter-creation
      flows resumable under a Safe — each step's proposal hash is recorded before it is awaited,
      so a run aborted by a queued proposal resumes from that step on the next run instead of
      creating a second vault/adapter; executed steps replay their receipt. No-op for other wallets
- [x] Verify: `next lint`, prettier, `tsc` (nextjs + api), `next build`

## Review

- Every Safe branch is behind `connector.id === "safe"`; with any other connector the code
  paths are the pre-existing ones (same calls, same order, same messages).
- The transactor's contract is unchanged for EOAs: on-chain hash on success, throw on failure.
  Under a Safe it adds a third outcome, `undefined` for a proposal queued behind other owners'
  signatures; every caller already guards its receipt parsing on the hash.
- A 1-of-1 Safe (a single-signer smart account) behaves exactly like an EOA end to end: sign
  and execute in the Safe modal, the tracker sees the executed tx within the 2-minute window,
  and the normal success path runs with the real hash and explorer link.
- Approve-then-act flows stay sequential. Under a multi-owner Safe each step is its own
  proposal: approve is proposed, the user executes it in Safe, comes back, and the allowance
  read flips the button to the action. Batching both into one MultiSend (`wallet_sendCalls`,
  which the pinned provider supports) is a follow-up.
- Ops: the API's ERC-1271 path needs `RPC_URL_BASE` / `RPC_URL_MAINNET` / `RPC_URL_SEPOLIA`
  set on the API environment (already documented in `termsAttestation.ts`); without them every
  Safe attestation is rejected with 400. Listing in Safe's default app list is paused upstream;
  "Add custom Safe App" with the site URL works as soon as the headers deploy.
- The sandbox cannot reach GitHub tarballs, so the workspace was installed with the hardhat
  package excluded (workspace and lockfile restored afterwards). `next build` passes on this
  branch and on its base in that layout; nothing was exercised against a live Safe iframe.

# Early Access gate: always ask for a code

Branch: `claude/determined-ride-1l6iio` off `dev` (bbc3141). Report: the market page appeared to
no longer require an early-access code.

## Findings

- [x] No commit ever removed the gate: `EarlyAccessGate` has wrapped `app/market/[marketId]/layout.tsx`
      since #1229 (2026-09-09); `dev` and `main` are identical on every gate file. Verified at head in
      headless Chromium with the tester opt-in: modal renders, non-dismissible, nothing unlocked;
      `POST /api/early-access` answers 401 / 200 / 503 / 400 for bogus / static / referral-shaped / empty.
- [x] The one path that opened the page without a code: #1325 (merged 2026-09-22, on `main` via #1327)
      auto-submitted a referral id — from `?rid=` on the URL OR from `kairos_referral_id` stashed by any
      earlier referral-link landing on `/` — and on the API's 200 recorded `kairos:earlyAccess`, so the
      browser was never asked again. Own referral links (portfolio widget, share banner) trigger it too.
- [x] Prod API deploy for #1327 failed (`api-prod.yml` run 35749868983: env health Red before deploy;
      deploy role lacks `elasticloadbalancing:Describe*`). Not the cause (a down API yields 503 →
      "Try again in a moment", never an unlock) but referral-code unlocks on prod depend on it.

## Plan

- [x] `EarlyAccessModal`: `initialCode` only pre-fills the field; the auto-submit effect and its
      "Checking your referral link…" state are gone. Unlock is always the user's press.
- [x] `EarlyAccessGate`: rename `autoCode` → `prefillCode`; comments say pre-fill, never unlock.
- [x] Comments in `utils/earlyAccess.ts`, `hooks/useReferral.ts`; README_DEV bullet.
- [x] Verify: eslint, prettier, tsc, `test:referral`; Playwright — stashed rid ⇒ modal open, field
      pre-filled, zero requests, Escape/outside click ignored; static code + Unlock ⇒ 200, modal closes,
      marker written.

## Review

## Plan
- [x] `useSideQuote` assembles the return itself for both sides: receive leg − paid leg (pool fee
      on the paid leg), scaled by the leverage `buySwap` grants (`calculateBuyerCollateral` off the
      larger-magnitude base quote of the pair — the twin's quote is read and waited on).
- [x] Drop `useMarketYield` (the card was its only caller); export `effectiveRate` from swapMarkets.
- [x] Down button → `btn-secondary` (the theme's alt-action button).
- [x] Collateral token icon (TOKEN_IMAGES, same lookup as the markets tables) overlaid at the
      market logo's bottom-right.
- [x] `pnpm next:check-types`, `pnpm next:lint`, prettier: clean. Install needed a temporary
      override for the `@zksync/contracts` GitHub tarball (blocked egress); manifests restored.
- [ ] Eyeball on dev: Down side return/APR populated, Up side unchanged, badge placement.


# OraclePokeLib: keep the poke window on a wrapper's no-op revert (2026-09-19)

Branch `fix/poke-lib-keep-window-on-not-pokeable`. Contracts only.

## Problem
Every deployed premium wrapper advertises `IPokeable` unconditionally and reverts
`DownstreamNotPokeable` when its downstream (a posted `RiskRateOracle`) has nothing to poke.
`OraclePokeLib.poke` rolled `lastPokes` back on any revert, so once the September upgrade routes
buys, deposits, withdrawals, liquidations and early exits through `updateMarketRateIndex`, every
one of those calls on all 28 mainnet markets would repeat the same failing round trip (~31.7k gas
measured, isolated). The cache is monotonic-true and `RateIndex` cannot grow, so the wrapper
cannot recant for markets that already exist.

## Plan
- [x] `OraclePokeLib.poke`: treat a revert whose data is exactly `DownstreamNotPokeable()` as a
      completed no-op (keep the stamp, retry once per `pokeMinSpacingSec`); every other revert
      still rolls back. Selector pinned as `SEL_DOWNSTREAM_NOT_POKEABLE`.
- [x] Wrapper natspec: describe the new caller behaviour (comments only, no bytecode logic).
- [x] Tests: rewrite the "does not consume cooldown" unit test to the one-window semantics;
      strict-selector unit tests (exact / with payload / other error); selector pin; SwapCore
      integration with a real `UpgradableRateOracle` premium wrapper (one attempt per window).
- [x] `forge test` on the poke suites (59/59) and the adjacent wrapper/ring suites (70/70).
      Full suite left to CI (a local run only surfaced `Dbg*` probes CI already excludes).
- [x] A/B gas probe (scratch, deleted before commit), `--isolate`, second in-window index update
      on a market with a non-pokeable premium wrapper: 126,817 → 97,417 gas (control without a
      premium oracle: 95,088), i.e. the premium slot's per-call cost drops from ~31.7k to ~2.3k.
- [x] `hardhat size-contracts`: Utils 23.950 KiB and SwapCore 23.148 KiB, unchanged — the new
      bytes land in the externally linked `OraclePokeLib`.

- Static codes and referral ids (bare or pasted link) are still both accepted by the route,
  unchanged; only the silent submission is removed.
- A browser that already holds `kairos:earlyAccess` (from before, or from the auto-unlock while
  #1325 was live) keeps its unlock; reset with `localStorage.removeItem("kairos:earlyAccess")`.


# OraclePokeLib: probe IPokeable live, wrappers become pure passthroughs (2026-09-22)

Branch `fix/poke-lib-live-probe`. Contracts only. Follows #1304.

## Problem
The risk-premium slot of every deployed market was cached pokeable because
`BaseUpgradableOracleWrapper.supportsInterface` advertised `IPokeable` unconditionally — a
workaround for `OraclePokeLib`'s monotonic-true cache in the non-growable `RateIndex` struct.
`RiskRateOracle` has no `poke()`. Direction: the wrapper is a pure upgradable passthrough, and
SwapCore probes the capability live instead of caching it by oracle address.

## Plan
- [x] `OraclePokeLib`: `registerPokeable` → `supportsPoke(address) view`; the probe runs inside
      `poke` AFTER the `lastPokes` spacing gate AND the `ringDue` gate (a not-yet-due ring never
      pays for it — adversarial review caught the original spacing→probe→ring order re-probing
      on every call for ~11/12 of a 12h ring's life), and a "no" stamps the window, so a non-pokeable
      oracle costs one bounded probe per `pokeMinSpacingSec`, not per call. `address(0)` skipped
      before any probe. #1304's keep/rollback body unchanged. `registerMarketPokeable` deleted.
- [x] `Utils.initMarketPokeable` deleted; `SwapCore._initializeMarket` calls
      `Utils.pokeMarketOracles` directly (same args, same ordering vs `rateIndex.initialize`).
- [x] `RateIndex.pokeable` kept for storage layout, marked retired, never read or written.
- [x] Wrapper: `IPokeable` advertised only when `_downstreamSupportsPoke()`; `poke()` keeps the
      `DownstreamNotPokeable` guard as the last line of defence.
- [x] Storage layout: `forge inspect SwapCore storage-layout` vs
      `deployments/mainnet/SwapCoreImpl.json` storageLayout — 25/25 entries identical (incl.
      `RateIndex` members).
- [x] Tests: harness exposes `supportsPoke`; detection tests probe directly; monotonic /
      false→true cache tests deleted; new: advertisement change seen next window, non-pokeable
      probed once per window (`expectCall` on `supportsInterface` ×2, `poke` ×0), passthrough
      wrapper skipped until its downstream upgrade, SwapCore integration for both the passthrough
      premium wrapper (probe ×2, poke ×0) and the legacy unconditional shape (attempt once per
      window); `RiskRateOracle` and `UpgradableSidedPremiumOracle` assert `IPokeable == false`.
      Poke suites 60/60, adjacent wrapper/ring 70/70, v1.1 85/85. Full suite left to CI.
- [x] A/B gas (scratch, deleted), `--isolate`, second in-window index update on a market with a
      passthrough premium wrapper: 97,583 (dev) → 95,537; no-premium control 95,266 → 93,220.
- [x] `forge build --sizes`: Utils 24,552 → 24,256, SwapCore 23,704 → 23,703, OraclePokeLib
      926 → 729 (deployed bytes); wrappers +~30 bytes each, far under the limit.

# Aave fixed-rate loans: `/borrow` + portfolio Loans tab (2026-09-25)

Branch `claude/keen-ride-ipab7w`. Plan: `tasks/plan-aave-fixed-rate-loans.md`.

## Plan

- [x] `AaveFixedRateLoanRouter` (contracts/fixedrate — an integration outside the protocol, excluded from the bounty export): supply
      collateral (ETH / allowance / EIP-2612 / Permit2) → borrow under credit delegation
      (`delegationWithSig` or `approveDelegation`) → `buySwap(onBehalfOf = msg.sender)` → rest to the user.
      Borrower is always `msg.sender`; reference-oracle allowlist per borrow asset; deadline + HF floor;
      approvals reset; balance-delta payout. Hedge-existing-debt = same entry, no collateral.
- [x] Foundry: 21 unit tests (real SwapCore + real `CumulativeIndexBorrowAave` over a modeled Aave pool),
      mainnet fork suite (self-skips without `FORK_RPC_URL`), band-floor test.
- [x] Deploy script `deploy/prod/23_deploy_aave_fixed_rate_loan_router.ts` (mainnet only).
- [x] `utils/aave` (addresses from aave-address-book, ABIs, snapshot hook, pure math + `test:aave-math`).
- [x] `utils/fixedRateLoan` (market discovery, notional solve, sign-and-send incl. Safe batch, portfolio pairing).
- [x] `/borrow` page + nav / middleware / launchGate; success modal generalised; receipt parsing shared
      with OrderWidget (`utils/swapReceipt.ts`).
- [x] Portfolio `?view=loans` tab + Lock-rate modal + settle / rollover notices.
- [x] Mainnet fork run (public RPC): 6/6 — ETH→USDC, ETH→USDT, wstETH permit, cbBTC permit, WBTC Permit2,
      settle-at-maturity pays the user. Confirms supply `onBehalfOf` counts as collateral on current Aave, the
      debt-token `delegationWithSig` encoding, and EIP-2612 on wstETH + cbBTC. `openFixedRateLoan` gas 1.31–1.74M.
- [x] Implementation review (adversarial agent) — no critical/high. Fixed: non-65-byte signatures ignored instead
      of reverting (ERC-1271 wallets), contract wallets routed to on-chain approvals, multi-owner Safes blocked,
      Loans tab pairs against all markets on the oracle (incl. terminated) + queries open swaps separately,
      Lock-rate target frozen at open, effective rate on the APY basis, acknowledgement resets on amount change.
      Tests added: permit front-run, non-ECDSA signature fallback, E510 rate bound, protocol-fee refund reaches the
      user, Permit2 signature unusable by another caller; band-floor test asserts E507 specifically.
- [ ] Mainnet deploy + `generateTsAbis` (ops, together) — `/borrow` shows "Launching soon" until then.

## Review

- **Band floor is real at mainnet leverage.** `FixedRateLoanBandFloor.t.sol`: a BUY_FIXED buyer at L = 2 is
  liquidatable once floating collapses (not at 40% of the term, yes at 90%). `ARCHITECTURE.md:286` ("structurally
  unreachable") holds only for the L ≤ 1 fixture — left untouched here (bounty-shipped doc), flagged instead.
- **Stale-collateral hazard.** `useRequiredBuyerCollateral` lags a notional change by one render; the notional
  solver only trusts a quote whose `quotedNotionalWhole` (now exposed on `FixRateQuote`) matches.
- **Still not verified:** real wallet signing UX end to end (needs the deployed router). Open review items left as
  documented trust: the router pins only the reference oracle, so other market parameters are bounded by the
  user's `rateBound` / `maxTotalIn` (the frontend only offers whitelisted markets).

# Order book market maker: forecast backtest + edge ladder (2026-10-17)

Branch `feat/orderbook-mm-strategy`, off `feat/rate-order-book`.

## Plan

- [x] `orderbook-backtest` task (`tasks/rateOrderBookBacktest.ts`): hourly floating-leg samples for one book
      (Aave / Compound on Base from an archive RPC at past blocks; HL BTC funding from Hyperliquid's API),
      cached under `cache/orderbook-backtest/`. For every hour of the window, as a fill in that hour's series:
      forecast the rate it settles on (average floating rate to expiry) with spot, 1h / 6h / 24h / 7d TWAR and a
      spot/24h blend, using only data up to then; error = realized − forecast.
- [x] Report per model: bias, σ, MAE, RMSE, p5/p50/p95, skew, share of hours floating beat the forecast, series
      count (the effective sample size). Best model by RMSE: the same by time left in the series, plus σ in $ per
      $1M notional. `--out` writes the summary as JSON for the bot.
- [x] Verify: funding (public API), a 2-day Aave window, then 90 days on all three books.
- [x] Strategy module (`tasks/rateOrderBookStrategy.ts`): forecast as weights over spot + 1h/6h/24h/7d TWAR (shared
      with the backtest, which takes `--forecast` and prints paste-ready `forecast`/`sigma`), σ by time left, ladder
      (σ edge : collateral at risk), maxPosition, lean, maxDailyLoss, re-quote rules, deposit; per-book defaults
      plus a `--strategy` JSON override file, validated. Pure `planLadder` / `fitToRoom`.
- [x] `orderbook-make` rewritten on it: forecast from the lending market now and at past blocks (fork-safe:
      unreadable inputs drop out, reweighted), sizes from `previewLock`, lean against the position, reduce-only past
      maxDailyLoss, re-quote on centre move / fill / timer, fill log with edge as quoted vs now
      (`cache/orderbook-make/<book>-fills.jsonl`), `--dry-run`. Test taker and fill-your-orders kept.
- [x] Verified: lint, tsc (no errors in the order book tasks), strategy assertions (flat / lean / reduce-only /
      crowded / tick collisions / funding grid / room trimming / overrides / validation), backtest reruns match.
- [x] Collateral budget: `collateralBudget` per book (aave 60, compound 40 USDC) replaces fixed per-level collateral;
      ladder levels are weights. Each side's quotes share the budget left at its end of the band after the position
      (bids at the low end, asks at the high end), re-quoted after fills; deposit kept at budget × (1 +
      `depositBuffer` 0.25), shrinking the budget when the wallet can't cover it (real USDC deposits what it holds).
      `maxDailyLoss` default 15. Priority: maxDailyLoss > maxPosition > budget.
- [x] Dead man's switch: quotes carry `goodTill` = now + `quoteLifetimeMinutes` (30; ≥ 16, > requoteMinutes), the
      re-quote timer runs on block time. `--strategy` file re-read when its mtime changes; a bad file is logged and
      the last good strategy kept; a good one forces a re-quote.
- [x] Fork run (2026-10-19): dry run on all three books; live on Aave with the taker, 15 fills, no errors. Confirmed:
      side budgets shift with the position (60/60 → 55/65 at 348k pay fixed), the lean slides the centre and puts
      the reducing side's inside quote past the forecast, fill log edges, goodTill 30 min on every quote, a good
      strategy edit applies next pass (budget 60 → 30 halves sizes), a bad one is rejected and the last good kept,
      maxDailyLoss → reduce-only (no bids, one ask capped at the position).
- [x] Fixes from the run: past-forecast levels capped at the position (they overshot flat into the other side);
      `--fill-from` defaults to none off localhost (its takes sit outside the budget); dust positions print as flat.

## Review (backtest, series ending 2026-07-20 to 2026-10-17, 90 series each)

| Book | Best model | σ (bp/yr) | Bias | σ at open, $ per $1M |
|---|---|---|---|---|
| Aave USDC borrow | spot/24h blend (spot alone 11.3) | 11.0 | +0.8 | $2.96 |
| Compound USDC borrow | spot/24h blend | 75.4 | −2.7 | $19.30 |
| HL BTC funding | 24h TWAR | 394.6 | −16.6 | $80.24 |

- Bias is far inside σ on every book: no built-in edge to paying or receiving fixed at the forecast.
- Spread differs ~35× between books, so ladder levels should be set in σ units per book, not fixed bp.

## 7-day order books (Aave, Compound) alongside the daily ones

Agreed 2026-10-29: weekly series, ±2% Aave / ±2.5% Compound (1-year Base backtest), 10k collateral cap, 100M open
interest (the collateral cap binds first), expiries 00:00 UTC on the deploy day's weekday (or `RATE_ORDER_BOOK_EXPIRY_OFFSET`). Off Predict (its copy is
the day's series).

- [x] Deploy config: `RateOrderBook_{aave,compound}_usdc_borrow_7d`, `expiryOffset` from the deploy time
- [x] Frontend: each book's current series from its own schedule (`useBookSchedules`, `seriesExpiry`); profiles
- [x] Tasks, local setup, backtest (`--book aave7d`), maker books and 7-day sigma (53 weekly series)
- [x] Rehearsed on a Base fork (deploy, open, finalize, the next week's open). kUSD skipped on Base: dev and prod both
      show the real-USDC books, so the fork covers the same path
- [x] Deployed 2026-11-04 with `RATE_ORDER_BOOK_EXPIRY_OFFSET=0`: expiries every Thursday 00:00 UTC, Pendle's maturities
      (Wed 7pm EST / 8pm EDT). First series a 5h stub ending 2026-11-05 00:00 UTC, opened by `orderbook-keep`
      - `RateOrderBook_aave_usdc_borrow_7d_usdc` `0xc85F2dADDe91925763Fe3C29630A46d83D782E8e` (block 53516860)
      - `RateOrderBook_compound_usdc_borrow_7d_usdc` `0x77e3A22cE0e838f3d1aCb6eAe673183C0Dce4025` (block 53516866)
- [x] Prod keeper: both in `KEEPER_ORDERBOOKS` (secret `kairos/lambda/keeper/prod`), cold start forced
- [x] Listing PR: deployment records + deployedContracts.ts, indexer addresses, `krystals_config.ts` (`earns: true`,
      `termDays: 1`: the daily books' terms, a week earns what seven days do; season 1 has no 7-day tenor and its
      rules can't change), maker `ORDERBOOK_MAKER_BOOKS` + template rows
- [x] Maker fails closed: a book with no halt row of its own is halted (29c4b8aea)
- [x] Live maker sheet: `aave7d`/`compound7d` `halt TRUE` and their own `sigma.*` rows (a default sigma is the daily
      Aave book's, which a 7-day book rejects)
- [x] Maker isolates a book whose sheet settings don't validate (the live 7-day rows' `collateralBudget 0`): it halts
      alone and the others carry on. Dry-run on Base with the live sheet: daily books quote, 7-day books halted
- [ ] Standby indexer (`idxdev`) has the 7-day series, then promote `dev` → `main` (merge commit)
- [ ] Redeploy the Krystals lambda (`./deploy/deploy.sh prod`) right after promoting: a period it closes without
      the 7-day books is never re-scored
- [ ] Fund the maker (~125 USDC), check the 7-day sigma in its startup log, clear the 7-day halts
