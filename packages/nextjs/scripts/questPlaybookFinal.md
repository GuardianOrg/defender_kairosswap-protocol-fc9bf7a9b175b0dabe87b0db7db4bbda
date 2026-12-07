# Playbook Quest: from quest end to a funded root

The Playbook Quest's counterpart of `questHorizonFinal.sh`, as steps rather than one script, so the winners' review
sits between the calc and the payout. Every number comes from `PLAYBOOK_QUEST` (`utils/quests/playbookQuest.ts`); the
calc is `scripts/playbookFinal.ts` (`quest:playbook-final`), the payout rules `utils/quests/playbookFinal.ts`.

The prizes ($1,000): the top 5 on points with the referral boost, the top 3 by P/L, everyone who did all five quests,
and everyone with a 24h prediction every day (each club $25 a wallet, sharing $150 if more than six qualify). There is
no raffle and no referral board: referrals only boost points.

```bash
export NEXT_PUBLIC_PLAYBOOK_QUEST_START=<unix>   # as the app's build; the length is PLAYBOOK_QUEST_DAYS (7 or 14) in code
# The quest starts at 00:00 UTC of that day (playbookSchedule), so round down before adding the days.
END=$((NEXT_PUBLIC_PLAYBOOK_QUEST_START / 86400 * 86400 + 86400 * <7 or 14, as PLAYBOOK_QUEST_DAYS>))
export PLAYBOOK_CLAIM_DEADLINE=<unix>   # one value for the deploy (step 5) and the tree (step 6)
DIR=~/playbook-final                    # exclude.json, linked.json, mm.json (market maker wallets) go here
NEXTJS=packages/nextjs HARDHAT=packages/hardhat
# Step 2 reads all three files: start them empty, then add to them in step 3.
mkdir -p $DIR && for f in exclude linked mm; do [ -f $DIR/$f.json ] || echo '[]' > $DIR/$f.json; done
```

1. **Export the referral bindings** (prod database), the quest's end as the cut-off. Every referral made before it
   counts, however old: the boost needs one friend who has traded $100 during the quest. Run it as soon as the quest
   ends and keep the file: a referrer attached to an existing account after the end would otherwise still be exported.
   Check the "Database:" line it prints names the prod database.

   ```bash
   # The prod database's credentials come from the kairos/api/prod secret (the kairos AWS profile), and the database
   # must be reachable from this machine (VPN or a tunnel). Through a tunnel, set DATABASE_HOST, DATABASE_USER,
   # DATABASE_PASS and DATABASE_DB yourself: with all four set, the script uses them instead of the secret.
   AWS_PROFILE=kairos SECRET_NAME=kairos/api/prod pnpm --filter @se-2/api export:referral-bindings --before $END \
     --out $DIR/bindings.json
   ```

2. **Final calc.** It refuses to run until the indexer has passed the end block on Ethereum and Base, and to write
   awards while any trade can't be valued at the end block (its P/L is unknown; `--allow-pending` counts it as $0, only
   for one that never can be valued).

   ```bash
   pnpm --filter @se-2/nextjs quest:playbook-final --final --bindings $DIR/bindings.json \
     --exclude $DIR/exclude.json --linked $DIR/linked.json --market-makers $DIR/mm.json --out $DIR/results
   ```

3. **Review the winners.** Every wallet is scored on its own and wallets are never combined, for any prize (the
   published rules; Vince, 2026-11-09: "wallets are separate for prize purposes"). `linked.json` lists wallets one
   person controls or funds (e.g. funded from the same source), one array per person. It is detection only: it never
   adds wallets' points, P/L, quests or streaks together. The calc uses it to:
   - **Disqualify self-referrals.** A friend wallet linked to its referrer (or a wallet that referred itself) never
     counts toward the boost. Referring your own wallet to earn the boost disqualifies every wallet involved, so if
     that friend traded at all during the quest, the calc puts both wallets out of every prize. A self-referred wallet
     that never traded during the quest (a link tried out long ago) is listed, not disqualified: decide it by hand.
     `self-referrals.csv` lists every self-referral, whether it would have boosted, and whether it disqualified.
   - **Flag linked winners.** `linked-winners.csv` lists every award of a linked group in which two or more wallets
     win. Check it for farming the clubs (one person collecting more than one club payout) and trading against
     yourself. Two linked wallets that each win a board place on their own trades are within the rules.
   - **Show trading against yourself.** `winner-checks.csv` has one row per winning wallet (points, P/L and both
     clubs), with its swap and Predict P/L and who its Predict trades were against. `Own_Wallets_As_Maker_Share` is the
     share of its fills taken from its own linked wallets. In `checks.csv`, `Referrer_Or_Friend_As_Maker_Share`
     counts makers linked to the referrer or its friends. A single outside maker behind most of a winner's fills is
     often one person's second wallet: link it if the evidence shows that, and re-run.

   The other files: `rows.csv` has every wallet (points, boost, boosted points, P/L, quests done, streak);
   `referrals.csv` every boost; `checks.csv` one row per points winner a boost helped, with who their friends traded
   against (a single outside maker filling most of the friends' trades).

   Wallets used to game the quest are disqualified from every prize: put each one in `exclude.json` under
   `disqualified`. That covers trading against your own wallet (a maker's side is never scored, so the profit only
   comes out by disqualifying), farming the clubs and any self-referral the calc didn't catch. A disqualified wallet
   still counts as the friend of an inviter who had nothing to do with it, so one wallet's disqualification never
   costs another its boost. `all` is for team and market maker wallets: out of every prize, and they neither refer
   nor count as anyone's friend. Per-category exclusions (`points`, `pnl`, `playbook-club`, `streak-club`) are for
   anything else fair play rules out. Repeat step 2 until it is clean.

4. **Read `awards.csv` and `summary.json`** (`unallocatedUsd` rolls into the next quest: club money nobody qualifies
   for, places nobody fills, and the cents a tie can't split).

5. **Deploy PlaybookQuestPrizes** on Ethereum (its own deployment name; Horizon's `QuestPrizes` is untouched). The
   tree's leaves are bound to the contract address, so this comes before the tree.

   ```bash
   (cd $HARDHAT && pnpm deploy:playbook-quest-prizes)
   CONTRACT=$(node -p "require('./$HARDHAT/deployments/mainnet/PlaybookQuestPrizes.json').address")
   ```

6. **Winners' tree**, which writes `public/quests/playbook-prizes.json` and prints the root and total. It refuses a
   calc that isn't final or isn't the Playbook Quest's, and checks the deadline against the deployment.

   ```bash
   (cd $NEXTJS && pnpm -s quest:prizes-tree --quest playbook --results $DIR/results --contract $CONTRACT)
   ```

7. **Fund and set the root** as the owner (tops up to the file's total, or `QUEST_PRIZES_FUND_USD`; skips once set):

   ```bash
   (cd $HARDHAT && QUEST_PRIZES_DEPLOYMENT=PlaybookQuestPrizes \
     QUEST_PRIZES_FILE=../nextjs/public/quests/playbook-prizes.json TS_NODE_TRANSPILE_ONLY=1 \
     pnpm run deploy run scripts/questPrizesFund.ts --network mainnet)
   ```

8. **Ship it**: commit `public/quests/playbook-prizes.json`,
   `packages/hardhat/deployments/mainnet/PlaybookQuestPrizes.json` and `packages/nextjs/contracts/deployedContracts.ts`
   (the deploy regenerates it). Winners see the claim sheet wherever the page mounts it with `PLAYBOOK_QUEST_PRIZES`
   (`hooks/useQuestPrizes.ts`).
