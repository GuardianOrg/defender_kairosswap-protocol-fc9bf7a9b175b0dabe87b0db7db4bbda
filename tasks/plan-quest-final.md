# Aion Quest (internally "playbook"): final spec (2026-11-06)

Named the Aion Quest on 2026-11-09 (Vince chose it from the options); the code, the env var and the prize deployment
keep the playbook name. A banner on every page links to /quest with the $1,000 in prizes for the whole quest (Vince:
"a banner appears on all pages directing people to the quest, banner must show the $1000 prizes"); the announcement
modal shows once on top of it.

Vince, verbatim: "do we have room to do a points prize and the P/L, referrals should just be a boost on top of that or a
boost based on the referees trading activity. Just don't make this too complicated, it should be clear and obvious
what to do on the quest page, click these buttons, and earn the most P/L + referrals. … selecting sample markets for
each section based on current spreads (be sure to have a small see all link someplace). Things like the swaps should
show a check as completed even if they don't use the one on the quest page. ie there should be one section for 24hour
predict, 30, 60, 90 day swaps. Goal should be for users to open and hold a swap in each tenor as long as possible 30,
60, 90. then do a daily 24 hour prediction everyday +1 loan, +1 carry trade, that's it. Finish this off, then do a
design and simplicity pass with apple product style."

This replaces earlier scoring and prize rules wherever they differ. Length is `PLAYBOOK_QUEST_DAYS` (7 or 14, set to 7:
Vince, 2026-11-09, "i want this to be a 7 day quest"); the start is `NEXT_PUBLIC_PLAYBOOK_QUEST_START`.

## The five quests (and nothing else)

The carry trade was dropped before launch (Vince, 2026-11-09: "pull the carry trade entirely from the quest"): a carry
trade isn't one click yet, and on-chain it was just a Borrow Fixed loan, so it only duplicated the loan quest.

Any trade made anywhere on Kairos (not only from the quest page) ticks its quest. There is no minimum size and no
minimum hold (Vince, 2026-11-06: "the only fucking minimum is $100 aggregate traded by a referral … Remove the $1000
requirement").

1. **24h prediction, every day.** A Predict trade on a 1-day book, or a 1-day swap. Ticks per UTC day; the daily streak
   is the run of consecutive days with one.
2. **30-day swap.** Hold one as long as you can.
3. **60-day swap.** Hold one as long as you can.
4. **90-day swap.** Hold one as long as you can.
5. **Fixed-rate loan.** One Borrow Fixed loan (router `caller`).

## Points: one rule

- **Rule:** 1 point for every $1 you hold, for each day you hold it, during the quest. That is notional × days held,
  summed over every trade that counts toward a quest, with nothing divided out (Vince, 2026-11-07: "Don't divide by
  100, we've had a lot of low volume traders"). A 7-day swap or 7-day Predict trade counts toward P/L and friends'
  volume, not points. Daily predictions count every trade the same way. There are no term, accuracy or streak
  multipliers. A wallet's total is rounded to whole points once, so a small trade's fraction of a point isn't lost.
- **Hold time:** stops when a swap leaves the wallet, as today.

## Referral boost (on points only)

- **Friends:** anyone who has ever joined with your link (`users.referred_by`), with no cutoff, once they have traded
  **$100 in total** during the quest. This is the quest's only minimum; it applies to the boost and to the referral
  count.
- **Boost:** one boost. Once a friend has traded $100, your points are doubled (2×). More friends or more volume add
  nothing (Vince, 2026-11-07: "You get one boost, when a friend trades $100, that's fucking it").
- **Traded:** what Horizon counted as volume. A swap's notional counts once when opened, and every Predict fill a friend
  takes counts.
- **Scope:** it boosts points only, never P/L.
- **Each wallet on its own:** each referrer wallet has its own boost, and each friend wallet's $100 is its own volume,
  never summed with another wallet's.
- **Self-referral:** referring your own wallet, or one you control or fund, never counts. Referring it to earn the
  boost disqualifies every wallet involved (the published rules): the final calc disqualifies both wallets of a
  self-referral whose friend traded during the quest, and lists one whose friend never traded for the review. It finds
  them from the linked wallets (`--linked`). A disqualified wallet still counts as an uninvolved inviter's friend.
- **Where it's computed:** the server (`app/api/quest/referrals`), because who referred whom is private. It publishes per
  referral code: how many friends have traded $100, and the boost. The dashboard applies each wallet's boost by `generateReferralId(wallet)`
  when ranking points, so the rank is the boosted rank.

## Wallets are separate

Every wallet is scored on its own, for every prize: points, P/L, both clubs and the boost. Trades in different
wallets are never added together, even when one person controls them (Vince, 2026-11-09: "wallets are separate for
prize purposes"; the "funded from the same source = one wallet" rule of earlier quests was for their raffle only).
Linked wallets are used only to find gaming: self-referrals, trading against your own wallet, and farming the clubs.
Wallets used to game the quest are disqualified from every prize. The published rules are the docs page
(`kairos-quests/aion-quest.md` in kairosswap/docs).

## P/L

P/L is the sum of the profit or loss, after fees, of the trades a wallet opened during the quest. It covers swaps and
Predict, and is the Horizon `Position.pnlUsd`. Open trades are valued now on the live board, and at the quest's last
block in the final calc. A trade that can't be valued yet counts as $0 and is shown as pending; the final calc refuses
to pay while any trade is pending, as today. Ties share a rank.

## Prizes ($1,000)

| Prize | Amounts | $ |
|---|---|---|
| Top 5 on points (with the referral boost) | $150, $100, $75, $50, $25 | 400 |
| Top 3 by P/L | $150, $100, $50 | 300 |
| All 5 quests done | $25 each; more than 6 share $150 | 150 |
| A 24h prediction every day of the quest | $25 each; more than 6 share $150 | 150 |

There is no referral board and no raffle. Ties split the places they cover equally, as today.

## The page (clear and obvious: click these buttons, earn the most P/L + points)

One page users visit each day, with no tabs and no mock data: everything on it is the connected wallet's live standing
(Vince, 2026-11-09: "I dont want tabs on this page. The page should be a single page they visit each day").

1. **Title:** "Day 3 of 7 · $1,000 in prizes · 4 days left" (or the upcoming / ended line).
2. **How it works:** three short lines.
   - Do the five quests: hold a 30, 60 and 90-day swap as long as you can, make a 24h prediction every day, and open
     one fixed-rate loan. Trades anywhere on Kairos count.
   - Earn 1 point for every $1 you hold in these trades, each day. When a friend you invite trades $100, your points are doubled.
   - Win with the most points, the best P/L, all five quests, or a prediction every day.
3. **Your progress:** the headline is what you'd win if the quest ended now, in dollars, with what each prize is for
   and "Not final: it changes until the quest ends" under it (Vince, 2026-11-09). Then points (boosted), P/L, rank on
   each, day streak, "4 of 5 quests done", and the boost ("2×" once a friend has traded $100, else "1×").
4. **Boost your points (invite),** above the quests (Vince, 2026-11-09). Vince, 2026-11-06: "the sharing quest section
   should have a link to share directly on X (eg Enjoying Kairos? Share it with your friends! 🎉 that we have already)
   or a copy referral link button. this widget should also show your current referral count and bonus multiplier".
   - **Lead line:** "Enjoying Kairos? Share it with your friends! 🎉".
   - **Two actions, side by side:**
     - **Share on X:** an `x.com/intent/tweet` link with the existing share text and the viewer's referral link. Reuse the
       site banner's text and URL builder (`components/ShareWithFriendsBanner.tsx`): move them into one shared helper,
       e.g. `xShareUrl(referralUrl)` next to `referralUrl` in `utils/referralId.ts`, and use it in both places, so the
       text lives in one place.
     - **Copy link:** copies the invite link (`referralUrl(code, "/quest")`), with a visible "Copied" state, and the
       link itself selectable if the clipboard is blocked.
   - **Two numbers:**
     - **Referrals:** how many friends have traded $100 or more this quest (the route's per-code `friends`); "–" while
       unknown.
     - **Boost:** "2×" with "Points doubled" once a friend has traded $100, else "1×" with "Not yet". The Referrals
       figure has "Traded $100+" under it.
5. **The five quests:**
   - **Each shows:** its name, one line on what to do, and its status (done check, days held, points).
   - **One obvious button** opens its trade. The trade shows a sample market chosen by current spread: the best Predict
     book; the best-APR side at the term for each swap; the lowest fixed rate for the loan. Its own Up/Down or Borrow
     button starts the transaction on the page.
   - **The 24h prediction** shows one box per quest day (1 to 7, or 1 to 14): a check once that day's prediction is
     in, grey for good once a day passes without one, today outlined (Vince, 2026-11-09).
   - **A small "See all" link** goes to the full page.
6. **Prizes:** the four rows above.

There is no separate rules list, and no jargon (notional, tenor, accuracy multiplier, netting).

## Leaderboard tab (2026-11-10)

The leaderboard's quest tab is the Aion Quest (it replaced the Horizon Quest's board; Horizon winners still claim from
the portfolio's prize sheet). Every wallet that traded during the quest, sortable by points (boosted) or P/L, with
quests done, the daily streak and what it would win if the quest ended now. It reads and scores with the dashboard's
own code (`usePlaybookScores`, `utils/quests/playbookBoard.ts`) and allocates with `allocatePlaybookPrizes`, so the
board, the dashboard and the payout agree. Once `playbook-prizes.json` is published it shows the final results.

## Design pass

Apple product style:
- one calm column, generous spacing, large clear type;
- one primary action per quest, quiet secondary links;
- Aurora theme tokens and DaisyUI only (CLAUDE.md: no hardcoded hex, semantic colours);
- works on a 390px phone and on desktop, light and dark.

## Launch (2026-11-10)

The code is done (PR #1597). What's left is configuration only someone with AWS and Amplify access can set, in this
order. Each value is read once: the API reads its secret at startup, and Next.js bakes `NEXT_PUBLIC_*` in at build time.

1. **Keys.** Run `openssl rand -hex 32` twice, one value for dev and one for prod (32 characters at least).
   - API: add `INTERNAL_API_KEY` to the Secrets Manager secrets `kairos/api/dev` and `kairos/api/prod`
     (`--profile kairos`).
   - Amplify: add `KAIROS_API_INTERNAL_KEY` with the matching value to the dev and main branch environments.
2. **Start.** Amplify main branch environment: `NEXT_PUBLIC_PLAYBOOK_QUEST_START=1794268800` (2026-11-10 00:00 UTC,
   which is 6pm CST on Mon Nov 9; Vince: "6pm CST is fine"). The quest ends 2026-11-17 00:00 UTC (1794873600), 6pm
   CST on Mon Nov 16. Any time on the launch day works: quest days are UTC days, so the
   quest starts at that day's 00:00 UTC. Optionally set the same value on dev for a dry run.
3. **Dev.** Merge the open quest PR into dev. A green CI deploys the API to dev (`api-dev.yml`) and Amplify builds dev. If the
   dev secret was added after the API started, restart `kairos-api-dev-si`.
4. **Smoke test on dev.** dev.kairosswap.com is a preview host, so /quest opens there even without a start.
   - `curl -i 'https://apidev.kairosswap.com/internal/referral-bindings?before=1794873600'` → 401 (no key sent).
     503 means the API has no key: restart it.
   - `curl -s https://dev.kairosswap.com/api/quest/referrals` → 200 JSON. 503 means the key is missing or doesn't
     match the API's.
   - With a real wallet: one trade per quest, from the quest page and one each from /predict, /borrow and a market page.
     Each ticks within a minute.
5. **Prod.** Release dev to main (a PR). The API deploys to prod (`api-prod.yml`), and Amplify builds main with the start
   baked in. If the prod secret was added after the API started, restart `kairos-api-prod`.
6. **Smoke test on prod.**
   - `curl -i 'https://api.kairosswap.com/internal/referral-bindings?before=1794873600'` → 401.
   - `curl -s https://kairosswap.com/api/quest/referrals | jq .window` →
     `{"startTs":1794268800,"endTs":1794873600,"scheduled":true}`. 404 means the start wasn't in the build; 503 means
     the key.
   - kairosswap.com/quest reads "Day 1 of 7 · $1,000 in prizes · 6 days left", "Quest" is in the footer (not the
     header nav), and the announcement shows once.
7. **Payout** (after 2026-11-17): `packages/nextjs/scripts/questPlaybookFinal.md`.

Not in code, and the founder's call: legal review of the prizes and official rules.
