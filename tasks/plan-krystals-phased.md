# Krystals: phased deployment (plan, 2026-10-15; Season 1 curve added 2026-10-16)

This sets the build order. `plan-krystals-relaunch.md` and `plan-krystals-social-game.md` stay as background. Everything in them that isn't listed below is **Phase 4: later or cut**.

**Scope change (founder):** drop the bet markets (RateUpDown, Daily Calls, Staked Calls). The Geodes, Kairos Noon, crews and other game-layer items wait for Phase 4.

---

## Phase 0: before anything ships (ops, about 1 day)

1. **Create a Safe** and move the KTK owner from the deployer EOA `0xFA2a…591A` to it. That EOA also holds every protocol admin role; move those too.
2. **Retire the old claim:** on Base, `KlaimKrystals` v1 (`0x7A42…d740`) → `pauseClaiming()`, then `KTK.removeApprovedMinter(0x7A42…)`.
   - Keep `mintingEnabled = true`, because the new distributor mints through it.
   - Read `isApprovedMinter` first, and remove every other minter.
3. **Do steps 1–2 now, not at launch.** Klaim v1 can still mint KTK for beta swaps on free mock tokens if the old core still accepts them, and that would inflate the very wallets Season 1 protects.

---

## Beta wallets: what they accrued (review, 2026-10-16)

This review was done from the repo only. This container can't reach the indexer or Base, so the live picture comes from `pnpm --filter @se-2/nextjs krystals:beta-report`, which reads the indexer's KTK tables.

**What is verified**
- **Three hand-run mint lists:** 515,257 KTK across 51 wallets. Their purpose comes from the quest snapshots removed in PR #1355 (`9a52790^1:packages/nextjs/app/leaderboard/questData.ts`).
  - `x2krystals.txt`: the Genesis Quest payout, 26 wallets, 274,980.5 KTK (floor 6,600; the top three got 38.6k, 25.7k and 19.3k).
  - `x2chronos-krystals.txt`: the Chronos Quest payout, 23 wallets, 230,276.5 KTK (floor 2,500).
  - `x-post.txt`: 10 × 1,000 KTK for X posts.
  - 8 wallets are on both quest lists.
  - Leaving out the deployer `0xFA2a…` (2,500) and two possible team wallets (`0x6160…`, `0x2A41…`) gives 48 wallets and 491k KTK, median 6,650, top wallet 76,263 (`0xaf08…`).
- **Klaim v1** paid `collateral × max(1, floor(term / 3600)) × bonusMultiplier`, which is 24 KTK per $1 of mock collateral per day, for settled, non-liquidated, non-early-exited swaps.
  - Total claims through it are unknown offline. The model's central estimate is about 4M; the high estimate is about 7.5M.
  - The beta report separates them by mint reason (`"Swap completion reward"`).

**What it means**
- At today's 10 Points per $1-day, a new wallet passes the median beta wallet (6,650 KTK) with about $19 of collateral held for 5 weeks.
- Cutting the base to 1 and then adding the Phase 3 lever stack mints about as fast as today. The levers cancel the cut.
- An uncapped per-$ rate ties beta's share to growth. Even at today's rule with no levers, beta (central estimate) ends a year with 0.6% of all Points in BASE and 0.04% in BREAKOUT. The Phase 3 levers shrink that further.

**Model:** `tasks/krystals-model/` (README there). Every figure below is a modelled estimate until the beta report and the Season 0 snapshot run on real data.

---

## Phase 1: mint the points users already have (target: about 1–1.5 weeks)

**What users get:** "Your Points are now Krystals on Base." They see one Claim button, and their current Points become Krystals 1:1.

**Snapshot ("Season 0")**
- **Source:** the existing mainnet Points, the leaderboard formula in `packages/nextjs/utils/leaderboard.ts`:
  - `10 × buyer collateral (USD) × days held`, capped at maturity;
  - credited to `originalBuyer`;
  - allowlisted and retired markets only, USDC/USDT, from the indexer `swaps` rows.
- **One scorer:** the UI, the snapshot script and later the weekly job all run **the same code** (`utils/leaderboard.ts`). Claimable amounts can then never disagree with what the UI shows. (Built without moving it: the script imports it from `packages/nextjs` directly.)
- **Cutoff `T0`:** a fixed timestamp (or block). Positions still open at T0 are counted up to T0, and Phase 2 continues them seamlessly.
- **Script:** `scripts/krystals/snapshot.ts`. It reads the indexer at a pinned block, writes `snapshot-T0.json` (`address → points`), excludes the insider list (team, treasury, deployer) and builds the tree.

**Contract (Base): `KrystalsDistributor`**, new, about 80 lines, Foundry-tested.
- `root` and `claimed[account]`, where `claimed` only ever increases.
- **`claim(account, cumulative, proof)`** mints `cumulative − claimed[account]` to `account` through `KTK.mint`, then sets `claimed[account] = cumulative`. Anyone can call it, so a relayer can claim for users.
- **Leaf:** `keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, cumulative))))`. It can't replay on another chain or contract.
- **`setRoot(newRoot, totalCumulative)`** can only be called by `rootPoster` (the krystals lambda's KMS key), which can do nothing else. It emits `RootUpdated` and checks that `totalCumulative` never decreases. The owner (a human wallet) pauses and unpauses claims and replaces the root poster. (Revised 2026-10-19; the Safe plan below is superseded.)
- **The distributor is the only approved KTK minter.**
- **No double claiming, by construction:** each root carries every account's *lifetime total*. Claiming the same proof twice mints 0, and a newer root only adds the difference.
- **Recipient:** the same address on Base. Contract wallets such as Safes that don't exist on Base get a manual recipient mapping in the snapshot. That's a handful of wallets today.

**Frontend:** the portfolio Krystals card shows "Claimable: X". The `KlaimModal` shell switches to Base and calls `claim` with a proof fetched from `GET /krystals/proof/:address` (API, MySQL) or from the static JSON.

**Beta KTK:** already in wallets on Base and left untouched. New Krystals add to the same balance (see Decision 1).

**Build:**

| Item | Effort |
|---|---|
| Shared scorer extraction | 0.5d |
| Snapshot script + tree | 1d |
| Distributor + Foundry tests + deploy | 2d |
| Proof endpoint | 0.5d |
| Claim UI | 1d |
| **Total** | **≈5 engineer-days** |

A light external review of the distributor is recommended; it's small.

### Built (2026-10-15, branch `claude/sleepy-einstein-gpi5er`)

| Piece | Where |
|---|---|
| Distributor (2.5 KB) | `packages/hardhat/contracts/krystals/KrystalsDistributor.sol` |
| Foundry suite: 32 tests incl. a fuzz over rising roots and the cross-language fixture | `packages/hardhat/test-foundry/krystals/KrystalsDistributor.t.sol` |
| Deploy (Base only; refuses to run without the Safe as owner) | `packages/hardhat/deploy/prod/24_deploy_krystals_distributor.ts` |
| Tree builder + audit (leaf matches the contract byte for byte) | `packages/nextjs/utils/krystals/merkle.ts` |
| Season 0 scorer (leaderboard Score as of the cutoff, exclusions, recipient mapping) | `packages/nextjs/utils/krystals/season0.ts` |
| Snapshot CLI (fetch or offline replay; fails closed) | `packages/nextjs/scripts/krystals/snapshot.ts` (`pnpm --filter @se-2/nextjs krystals:snapshot`) |
| Claim UI: portfolio Krystals card shows "+X claimable" and a Claim button; `KlaimModal` sends one `claim` on Base | `hooks/useKrystalsData.ts`, `components/KlaimModal.tsx`, `utils/krystals/distributor.ts` |
| Tests | `pnpm --filter @se-2/nextjs test:krystals` (in `next:test`), `forge test --match-path "test-foundry/krystals/*"` |

**Contract behaviour beyond the spec above:**
- A repeat claim reverts with `NothingToClaim` instead of minting 0.
- Lifetime minting through the distributor can never exceed the Safe-signed `totalCumulative`. That bounds what a malformed tree could mint.
- `RootUpdated` carries an `epoch` counter.

**Proofs are served as static files** (`public/krystals/<root>.json`, one per root; override the location with `NEXT_PUBLIC_KRYSTALS_TREE_URL`). The UI reads `merkleRoot()` and fetches that root's file. It only trusts the file if the file names this distributor, Base and the same root, and the wallet's proof verifies locally. A root whose file isn't published yet shows "Claims open soon". Phase 2 can move the files to S3 or the API without a contract change.

**Launch runbook (Phase 0 + 1):**
1. Safe on Base. Pick `T0`.
2. Deploy: `KRYSTALS_DISTRIBUTOR_OWNER=<Safe> pnpm hardhat deploy --network base --tags KrystalsDistributor`, then verify on Basescan.
3. Retire Klaim v1: `pauseClaiming()`, then `KTK.removeApprovedMinter(0x7A42…)`. Read `isApprovedMinter` for any other minter.
4. `KTK.addApprovedMinter(distributor)`. Move the KTK owner to the Safe.
5. After `T0` (the indexer must be past it): `RPC_URL_1=… pnpm --filter @se-2/nextjs krystals:snapshot --cutoff <T0> --distributor <addr> --exclude insiders.json --recipients recipients.json --out ./s0`.
   - It refuses to run if any wallet with contract code on mainnet has no recipient entry.
6. Review `s0/season0.json`, then publish `s0/inputs.json` so anyone can replay it with `--inputs`.
7. Copy `s0/<root>.json` to `packages/nextjs/public/krystals/` and ship the frontend. Run `generateTsAbis` so `deployedContracts[8453]` has the distributor.
8. Safe: `setRoot(root, totalCumulative)` with the values the script printed. Claims go live.

---

## Phase 2: automated tracking and weekly claims (target: about 2 weeks after Phase 1)

**A scheduled job runs every Wednesday at 00:00 UTC.** It can be a GitHub Action cron or an ECS task; the keeper lambda already has the KMS-signer pattern.

Each run does the following:
1. Pins a mainnet block and reads the indexer.
2. Closes the week and adds its credit to each account's **cumulative** total. Season 1 changes this from a full lifetime recompute to closed weekly manifests; see "Phase 2 changes required by Season 1" below.
3. Checks the invariants and fails loudly if any break:
   - no account's cumulative ever decreases;
   - the total equals the sum of accounts;
   - the result matches the previous root plus this week's delta.
4. Writes the tree and per-address proofs to MySQL (`krystal_points` table: week, address, cumulative, proof) and to S3, and publishes a manifest with the config hash.
5. Proposes the new root.

**Two ways to set the root:**
- **(A) Safe proposal (recommended to start).** The job submits the transaction to the Safe and a signer approves it weekly. A human stays in the loop, and it takes about 2 minutes a week.
- **(B) Fully automated.** A KMS `rootSetter` key on the distributor, guarded on-chain by a per-root increase cap and a 24–72h delay that the Safe can cancel.

**The UI** shows live provisional points (the same scorer, run in the browser or the API), "claimable now" (last root minus claimed) and "next update Wednesday".

**Build:**

| Item | Effort |
|---|---|
| Job + invariants + MySQL table | 2–3d |
| Safe proposal integration | 1d |
| UI states | 1d |
| **Total** | **≈5 engineer-days** |

---

## Phase 2 changes required by Season 1

The weekly job above stays, with two changes:
- **Weeks close once.** Each Wednesday 00:00 UTC run scores week `w` with `utils/krystals/season1.ts`. It writes `week-NN.json` (per-account weight and Krystals, the budget, pinned blocks, the scorer's git sha) and never recomputes a closed week. Late data is booked in the current week.
- **Leaf** = head start + Season 0 + the sum of closed weeks. It never decreases, and the total never passes the cap.

T0 is a UI cutover: Season 0 Points freeze and the 10/$-day accrual stops showing. The scorer can publish weeks 1..n afterwards without backdating anything.

## Phase 3: Season 1 (decided 2026-10-19)

**Cap: 21,000,000,000 Krystals, total, ever.** Enforced by the weekly job's invariant and the Safe signers (`KrystalsDistributor.setRoot` only checks that the total doesn't fall).

**Head start: 2% of the cap (420M) to early wallets.** Cut from 5% on 2026-10-19, before any claim: 5% was too much for a cohort of about 80 wallets.
- Early = beta KTK on Base (4,991,695 across 73 wallets on 2026-10-19) + Season 0 Points at T0 (211,945 across 15 wallets on 2026-10-19, before insider exclusion).
- Each wallet keeps its relative size: target = its early balance × 420M / the cohort total, about ×81. The first Season 1 root mints the difference over what it already holds on Base.
- No other protection. A wallet that stops trading is diluted by everyone who keeps going.

**Emission: the other 20.58B in weekly budgets that halve every 12 weeks. Each 12-week block is a season.**

| Season | Weeks | Budget per week | Minted by its end (of 20.58B) |
|---|---|---|---|
| 1 | 1–12 | 858M | 50% |
| 2 | 13–24 | 429M | 75% |
| 3 | 25–36 | 214M | 88% |
| 4 | 37–48 | 107M | 94% |

Seasons start on their own, on dates fixed by T0. A rule change for a coming season (levers, new sources) is announced in advance and applies only from that season's first period; closed periods are frozen. `HALVING_WEEKS` is one constant. The lambda closes 6-hour periods (1/28 of the week's budget each) and sets a new root after each.

**Weekly split: pro rata by weight. Only that week's activity counts.**
- **Swap market legs and order book fills:** weight = notional (USD) × days held in the week × tenor multiplier (1d ×1, 30d ×2, 60d ×3, 90d ×4).
- **Losers ×10:** a position that closes at a loss (rate P&L excluding fees < 0, including early exits and liquidations) adds 9 × its whole accrued weight in the week it closes, so over its life it weighs 10× a winner. Hedged pairs earn on both legs.
- **Order books:** each fill is a position for the maker and the taker, from the fill to the series expiry. Win or loss per account per series comes from `Finalized`: `fixedCash + indexUnits × settlementIndex` below zero is a loss.
- **LP:** capital × days × the pool's tenor multiplier.
- Only allowlisted markets and order books count. No kUSD or test-token markets. No USDC or other payouts, only Krystals.

**Build**

| Item | Status |
|---|---|
| Scorer core: cap, schedule, head start, weights, split (`utils/krystals/season1.ts`, tests in `test:krystals`) | Done |
| Indexer: order book `Filled` / `Finalized` / `Claimed` (books are on `feat/rate-order-book`) | Next |
| Inputs: swap legs with P&L sign, order book fills per account and series, LP capital-days | |
| Weekly job, manifests, Safe proposal | |
| T0 UI cutover | Before T0 |

The 2026-10-16 Step-Down design (rate table, Genesis share, protocol fee gate) is superseded. Its model stays in `tasks/krystals-model/` for reference only.

---

## Phase 4: later or cut

| Item | Verdict |
|---|---|
| Geode drops to pre-qualified wallets (Aave borrowers, etc.) | **Pitch: first add-on after Phase 3.** It's the only zero-budget lever that reaches thousands of real Aave borrowers. Snapshot + checker + a one-time bonus on first trade ≈ 3 engineer-days |
| Share cards (Founder #, points, loss) | Phase 4. Cheap and helps virality |
| Founder numbers / badges | Phase 4 |
| Crews | Phase 4, once there are 50+ users |
| Daily Noon card, Daily Calls, streaks, Storm Days | Cut (the bet markets are dropped) |
| Mine Rate curve, veins, Ore/Crack, House Levels, Balance heatmap UI | Cut. Phase 3 levers 2, 3, 5 and 6 replace them with simpler rules |
| Rekt Refund draw, Mine Pools, House Vault | Cut for now |

---

## Decisions

1. **Vehicle:** reuse the existing **KTK** token on Base, with the new distributor as its only minter? That's the fastest option, and beta balances stay in place. The alternative is a fresh soulbound token. Recommendation: **reuse KTK** for Phase 1, with ownership on a Safe.
2. **Phase 1 cutoff T0** and beta: decided in Phase 3. Early wallets get a 2% head start of the 21B cap, nothing else.
3. **Root setting:** (A) Safe approval weekly, or (B) automated key with an on-chain delay. Recommendation: A first.
4. **Phase 3 numbers:** decided 2026-10-19: 21B cap, losers ×10, 12-week halving = one season (one constant).
5. **"Go back to one day":** does this mean the 1d swap markets replace the bets as the daily product? The Phase 3 tilt toward longer markets stays either way.
