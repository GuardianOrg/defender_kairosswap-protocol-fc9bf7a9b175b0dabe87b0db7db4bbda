# Playbook Quest: the referral category (decided 2026-11-06)

> **Superseded** by `tasks/plan-quest-final.md` (the Aion Quest). Kept for history: its prizes, raffle and wallet
> rules no longer apply.


Length: 7 or 14 days, `PLAYBOOK_QUEST_DAYS` in `utils/quests/playbookQuest.ts` (Vince: "we also need the option to run
this for 7 or 14 days based on a var"). The streak club then asks for a trade every day of the quest.

Vince: "lets just go with the incentive that encourages user referral and more wallets trading, its ok if it gets gamed
at our scale. but rewards should be based on volume, so the more referrals x volume is where the winner should come
from, plus a raffle for anyone who refers a trader that does more than $100 in collateral for 1 day".

The rules are in `PLAYBOOK_QUEST.referrals` (`utils/quests/playbookQuest.ts`) and the scorer is
`utils/quests/playbookReferrals.ts`, with tests. The study that came before this decision, including why no
wallet-only rule stops self-referral, is in `tasks/plan-quest-referrals-study.md`.

## The rules

1. Share your link. A friend is anyone who has ever joined with it: no cutoff, old referrals count the same.
2. Your score is the number of friends who traded × the dollars they traded during the quest. For example, 3 friends
   trading $20,000 each scores 3 × $60,000 = 180,000.
3. The top 3 referrers win $200, $100 and $50.
4. For every friend who has $100 or more of collateral in one trade, of any kind, for 24 hours, you get a raffle ticket
   (Vince: "$100 collateral in any kind of trade for 24hours"). A Predict trade counts once it's held until its day's
   market settles, since none can last 24 hours. 6 winners get $25 each. The top 3 don't enter, and each wallet can
   win once.

## How it's measured

- **Volume:** a swap counts its size once, when opened. Every Predict fill a friend takes counts as volume, as the
  Horizon Quest counted volume.
- **Window:** only trades inside the quest score.
- **Who counts as a friend:** every wallet bound to you (`users.referred_by`), however long ago. Vince, 2026-11-06:
  "any previous referrals should give the same boost, no cutoff".
- **Raffle collateral:** a swap's buyer collateral, or what the order book locks for a Predict trade. A swap's hold
  stops when it leaves the wallet, and a swap liquidated before 24 hours doesn't count.
- **Gaming:** superseded. Wallets are never merged: every wallet is scored on its own, linked wallets only find
  gaming, and referring your own wallet disqualifies (tasks/plan-quest-final.md → Wallets are separate).

## Prizes ($1,000)

| Prize | Who wins | $ |
|---|---|---|
| Top referrers | 1st $200, 2nd $100, 3rd $50 | 350 |
| Referral raffle | 6 × $25; a ticket per friend with $100+ collateral in one trade for 24 hours | 150 |
| Top 5 on points | $100, $60, $40, $25, $25 | 250 |
| Every trading quest done | $25 each; more than 6 share $150 | 150 |
| Daily streak, every day of the quest | $25 each; more than 4 share $100 | 100 |

## Notes

- **Predict collateral is small.** A Predict trade locks very little collateral: about $0.41 per $10,000 traded for a
  day. So a single Predict trade reaches $100 of collateral only at very large sizes. On 30/60/90-day swaps, $100 of
  collateral is roughly a $45,000 30-day swap, or less at longer terms.
- **Pipeline:** the board is scored on the server (`app/api/quest/referrals`) from the API's private bindings
  (`/internal/referral-bindings`, no schema change). It publishes codes and totals only. The final calc
  (`scripts/playbookFinal.ts`) scores it the same way.
