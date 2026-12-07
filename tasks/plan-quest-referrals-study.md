# Referral program study: what can't be gamed with extra wallets (2026-11-06)

This is a multi-agent study. Three researchers covered sybil-proof mechanism theory, how exchanges and points programs
handle referrals, and Kairos's own costs. Eight designers then each took a different angle, two attackers per design
tried to profit with extra wallets, and three judges scored the results.

| Design | Attack verdicts |
|---|---|
| Verified Crews: friends count only after a one-per-person Coinbase check, and the score counts verified people, with volume counted up to a cap per person | weak, weak |
| Crew Cup, backed by fees: crews ranked by the fees they pay Kairos, and no crew can ever win more than it paid | weak, broken |
| Team Bonus + Team of the Week: rewards that pay a team no more than one wallet holding all its points | broken, weak |
| Crews & Regulars | broken, broken |
| Crew Boost + Welcome Tickets (two-sided, one board) | broken, broken |
| Team Boost: your friends' trading multiplies your own score | broken, broken |
| Crew Cup: a referral pot that counts only verified people, with a cap per person per day | weak, weak |
| Crews: one score for you and everyone you bring | broken, broken |

## 1. The rules

1. Share your link. Anyone who makes their first Kairos trade after joining with it becomes your friend, and they keep all their own points and prizes.
2. A friend counts once they verify with Coinbase (free, about a minute). From then on their quest points add to your crew score, up to 500 points for each day since they verified, while your own points stay on the main board.
3. The top 3 crews win $200, $100 and $50, as long as you have verified too and have at least 3 counted friends, and a crew never gets more than $25 per counted friend.
4. Every day a verified new trader opens a trade, they get a raffle ticket, and so does the verified person who invited them.
5. We draw one $15 winner for every 40 tickets, up to 10 winners, and a ticket can win more than once.

## 2. Prizes

| Prize | Who wins | How much |
|---|---|---|
| Main board (unchanged) | Top 5 on quest points | $100 / $60 / $40 / $25 / $25 = $250 |
| Playbook club (unchanged) | $25 each, shared if more than 6 qualify | $150 |
| 14-day streak club (unchanged) | $25 each, shared if more than 4 qualify | $100 |
| Crew board | Top 3 crews with 3+ counted friends, paid to the person who shared the link, at most $25 per counted friend | $200 / $100 / $50 = $350 |
| Raffle | One $15 winner per 40 tickets, up to 10 | up to $150 |
| **Total** | | **up to $1,000** |

- The full $200 needs 8 counted friends, the $100 needs 4 and the $50 needs 3.
- Any money not paid out rolls into the next quest. That covers money held back by the per-friend limit, missing crews, and a raffle with fewer than 400 tickets.
- **Cash needs a written yes from Base** that its Coinbase check works only for ID-verified accounts. Without that, the same rules pay in Krystals, or the $500 is held for the next quest. That choice is yours, Vince.
- We never pay cash based only on Coinbase's free on-chain badge. One account can put that badge on 3 wallets. Testing showed a crew leader with 1 real friend could then qualify for $3-5, and two people together could take $164-275.

## 3. Why extra wallets don't pay

No rule that looks only at wallets can tell a friend from your own second wallet. So the referral cash pays only for something one person can't multiply: a Coinbase account, and each account can be tied to one Kairos wallet, ever.

Your own points never count for your crew. That means moving your trading into extra wallets, or trading with yourself, adds nothing. Wallets nobody verified count for nothing.

**Worked example.** A bozo has 50 wallets, $5,000 and one Coinbase account. He trades $10,000 in all 50 wallets every day for 21 days, Up in half and Down in the rest, which costs about $7 in fees plus $20-80 in Base gas. He ends with 0 counted friends, $0 from the crew board and 0 tickets for inviting. He is $30-90 worse off than with one wallet, which would get the same welcome tickets any single newcomer gets.

The only way to add a counted friend is another real person's Coinbase account that has never been used with Kairos. Each one is worth at most about $40 to a cheater: $25 of prize room, plus up to 42 tickets at no more than $0.375 each. At least 3 are needed before a crew can win anything.

Nothing is taken from the friend. Their points, main-board prizes and own tickets are the same whoever's link they used.

## 4. Why real referrers will push hard

**Worked example.** Maya has 4 verified friends:
- three trade $10,000 on Predict every day, about 4,200 points each over the quest;
- one holds a $25,000 30-day swap for the whole quest, 10,500 points.

Her crew has 23,100 points and can win up to $100. Four more friends like these unlock the full $200, and near a cut-off one more friend is worth $50-100.

Each of those friends also earns her a raffle ticket every day they trade, about $8 for a friend who trades all 21 days when the raffle is full, and earns the friend the same.

Her own trading doesn't count here. So a community lead who never trades can win, and a whale can't buy this board with his own volume. A friend counts for up to 500 points a day from the day they verify, so Maya will push friends to verify on day one and trade daily.

## 5. What gets built

About 8-10 dev days. Base Verify access is the one outside dependency.

- **Day 1, outside work.** Submit Base's Base Verify interest form and ask three things in writing:
  - Does a Coinbase token require an ID-verified account?
  - Is a mini app required for a normal web app?
  - When would access come?

  Use one app ID for dev and prod.
- **Identity API (2-3 days, once access is granted).**
  - New `packages/api/src/routes/identity.ts` with `POST /identity/base-verify`. The wallet signs in, and the server calls verify.base.dev with a secret key from AWS Secrets Manager. A 404 sends the user through Base's redirect; a 200 stores sha256(token).
  - Migration `infra/schema/migrations/V14_00__identity_tokens.sql`: wallet as primary key, provider, token_hash, verified_at, and UNIQUE(provider, token_hash) so each Coinbase account maps to one wallet, ever.
  - Add `verifiedAt` (never the token) to `GET /internal/referral-bindings` (`packages/api/src/routes/internal.ts`, `util/referralBindings.ts`).
- **Terms fix (0.25 day).** `packages/api/src/routes/terms.ts` should drop referral codes that no user owns, as `/referral/attach` already does.
- **Config (0.5 day).** In `packages/nextjs/utils/quests/playbookQuest.ts`:
  - replace `friendBonus`, `ticketFriendPoints` and `maxTicketsPerReferrer` with `crews {pointsPerVerifiedDay: 500, minCountedFriends: 3, usdPerCountedFriend: 25, ranked: 200/100/50}` and `raffle {usdEach: 15, ticketsPerWinner: 40, maxWinners: 10}`;
  - remove `referralPoints` and `raffleTickets`; `referralPotUsd` stays at $500.
- **Scorer (2 days).** `scoreCrews` in `packages/nextjs/utils/quests/playbookReferrals.ts`:
  - Keep today's friend rule: the first trade must fall inside the quest and after the sign-up (`fetchFirstKairosTrades` in `playbookData.ts`).
  - New rule: a wallet's own link is ignored if someone joined through that wallet's link first. This kills referral loops and last-day crew sales.
  - Counted points = min(the main-board points from trades opened after verifying, 500 × days since verifying), using the same `summarizeProgress` the main board uses.
  - Eligibility, then prize = min(place prize, $25 × counted friends).
  - Tickets for each UTC day a qualifying trade was opened. Days a swap is merely held don't count.
  - Draw with replacement: remove the splice at `playbookReferrals.ts:210` and draw min(10, floor(tickets/40)) times.
  - Take `selfFillFactor`, `ownNettingFactors`, "first 2,000 count double", "each wallet wins once" and hand-review merges out of the referral scoring path.
- **Tests (1 day, in CI).** `playbookReferrals.test.ts` and `playbookFinal.test.ts`:
  - one Coinbase account with N wallets earns $0;
  - the per-friend $25 limit;
  - the late-verify limit;
  - loops;
  - ties;
  - draws with replacement.
- **Board route (0.5-1 day).** `packages/nextjs/app/api/quest/referrals/route.ts` publishes by code only: counted friends, crew points, rank, prize unlocked and tickets. It never shows who referred whom.
- **UI (1.5-2 days).** `components/quest/QuestReferrals.tsx` and `QuestDashboard.tsx`, in DaisyUI with the Aurora theme:
  - a crew card: "3 of 3 friends verified · 2 traded today · up to $75 unlocked · 41 tickets";
  - a "Verify with Coinbase" button that signs with wagmi `useSignMessage`;
  - the friend's view: "Verify to count for your inviter and get a ticket every day you trade".
- **Final calc (1 day).** `utils/quests/playbookFinal.ts`, `scripts/playbookFinal.ts`, `scripts/questPlaybookFinal.md`:
  - snapshot at quest end, prize limits and rollover;
  - publish the ticket list and its hash, then a later Ethereum block as the seed;
  - drop `--merge` as a way of enforcing the rules.
- **Ops before day 1.** The real-USDC Base daily books were deployed with a total deposit cap of 10,000 USDC (`packages/hardhat/deploy/rateorderbook/01_deploy_rate_order_book.ts:127`). Read the live value and raise it far above any one person's capital, and check open-interest headroom. Otherwise one farmer who parks about $10k blocks every new friend from Predict.
- **Copy (0.5 day).** `tasks/plan-quest-referrals.md` and the docs page: the 5 rules first, then worked numbers.
- **Only if you choose the Krystals fallback (+1 day).** `utils/quests/coinbaseVerified.ts` reads the free on-chain Coinbase badge on Base. Confirm the addresses from github.com/coinbase/verifications on basescan first.

## 6. What we give up / residual risk

- **Borrowed real identities.** This is the floor no rule can get below.
  - Three lent Coinbase accounts in an empty field are worth $75 on the board plus $45 in the raffle, about $120, or $40 each.
  - Sweeping the whole $500 needs 15 lent accounts, about $33 each.
  - Each account works once, ever, and is then tied to that wallet.
  - Lowering the per-friend prize limit to $15-20 brings this down to about $30-35 per account, at some cost to growth pull. Your call.
- **Existing traders can look new once** by verifying a fresh wallet. The same ~$40 limit applies, once per person.
- **Base dependency.** Access needs Base's approval, the mini-app requirement is unclear, and so is whether its check requires ID. If Base says no, there is no cash; you choose Krystals or holding the $500.
- **Reach.** Friends need Coinbase, and some regions have none. Friends who don't verify count for nothing on the crew board but keep everything else. Some of the $500 may roll over.
- **Volume is capped on purpose.** Points are almost free to make on Predict (about $0.0003 each), so above 500 a day per friend volume can't be safely rewarded. In practice the crew board ranks verified people times their days. A whale friend counts like a $25k-a-day trader.
- **One wallet per Coinbase account.** Moving it to another wallet would need support.
- **Not changed, but still buyable.**
  - The main board: about $16-20 of Predict fees buys about 420k points, and fills between your own wallets at off-market prices can lock in the ×2 bonus for being right. That puts up to $250 at risk.
  - The streak club: about $0.30-0.70 per extra wallet, so a farmer can take about $70-90 of its $100.
  - Neither is a referral leak, and both exist today. Possible fixes, your call: pay the streak club once per verified Coinbase person, judge "in profit" against the book's middle price at entry, or cap each main-board prize at the fees that wallet paid.
- **Legal.** The raffle needs counsel's sign-off. Nothing checks country, so don't read Coinbase's country badge unless counsel asks.
- **Not checked in this session.** Base Verify's ID requirement, the live deposit cap, and rental prices for identities.

## 7. Runner-up

The judges' second-highest scorer was the verified Crew Cup with a cap of 500 points per person per day. Its best idea, the per-day cap, is already in this design, so it isn't a separate choice.

The real alternative is the **Crew Cup backed by fees**. Crews are ranked by the fees they pay Kairos, the leader's own fees count in full, and no crew can win more than it paid. No identity check is needed, because wash trading always loses at least the gas.

Prefer it if Base won't grant Base Verify or confirm ID-only tokens, you want cash rather than Krystals, and you're happy for the pot to reward swap and loan volume rather than headcount or daily Predict use. It needs three fixes first:
- count only 30/60/90-day Aave swaps, Borrow Fixed loans and Predict, since the 8x 1-day swaps break it;
- cap each swap's credit at half the buyer's collateral;
- use the treasury's pool share at the lower of open and quest end.

The costs: Predict-only crews earn almost nothing, a solo whale with no referrals can win, and much of the $500 may roll over.

## 8. Sources

- Douceur, "The Sybil Attack", IPTPS 2002: without an outside identity check, one person's many wallets can't be told apart.
- Douceur & Moscibroda, "Lottery Trees", SIGCOMM 2007: passing a share of a friend's odds up to the referrer pays fake friends. Pachira's rule shows a referral tree is worth exactly one merged wallet.
- Emek, Karidi, Tennenholtz & Zohar, "Mechanisms for Multi-Level Marketing", EC 2011, Lemma 4: no split-proof scheme can promise a referrer a fixed share of a friend's reward.
- Lv & Moscibroda, "Fair and Resilient Incentive Tree Mechanisms", PODC 2013; Babaioff, Dobzinski, Oren & Zohar, "On Bitcoin and Red Balloons", EC 2012.
- Ju, Miyagawa & Sakai, JET 2007: proportional payouts are the only ones that can't be gamed by splitting, so the raffle draws with replacement.
- dYdX Affiliate Booster, Sprint 3 (Jul 2025) and the 2026 rounds: dropped counting wallets for anti-farming reasons and required 5+ new users with 5+ trades. dYdX rewards principle: "self-trading should not be profitable".
- Binance, Bybit, OKX and Arkham referral terms: one ID-verified person per referral.
- Base Verify: github.com/base/base-verify-demo (docs.md) and blog.base.dev/base-verify, giving one fixed token per Coinbase account per app.
- Coinbase on-chain verification: help.coinbase.com (up to 3 wallets per verification) and github.com/coinbase/verifications.
- Schmitt, Skiera & Van den Bulte, Journal of Marketing 2011: referred customers are worth 16%+ more.
- Repo:
  - `packages/nextjs/utils/quests/playbookQuest.ts:195-214` (today's prizes and referral rules)
  - `packages/nextjs/utils/quests/playbookReferrals.ts:74-210` (carve-outs and the splice in the draw)
  - `packages/nextjs/utils/quests/playbookProgress.ts:96-101` (only the biggest trade per day counts)
  - `packages/hardhat/deploy/rateorderbook/01_deploy_rate_order_book.ts:117-127` ($10k minimum order, 2.5 bp/yr fee, 10,000 USDC deposit cap)
  - `packages/api/src/routes/terms.ts:124` (referral codes aren't checked for an owner)
  - `tasks/lessons.md` (the hard-requirement, earn-at-a-rate, no-unrequested-gates, plain-words and never-take-from-the-friend lessons)
