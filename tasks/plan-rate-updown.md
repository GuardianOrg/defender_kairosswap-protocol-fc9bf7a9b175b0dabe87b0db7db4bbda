# Plan: Rate Up/Down — daily rate markets (USDC + USDT on Ethereum)

Branch: `feat/rate-updown` (PR #1418). Status: **contract (self-healing, no Chainlink), tests, deploy scripts, mainnet fork test,
/bet page and keeper lambda task done and reviewed. Missed ticks never void a round (gap fill): done. The owner seed
was removed (user, 2026-10-12: "there shouldnt be a special depositSeed ... This is a simple courtesy bet, just use
the same public method as all bets to seed the markets"): liquidity is ordinary bets. The first mainnet USDC market
(0x131Eb79B…, old seed bytecode) is abandoned. Next: testnet dry run, then launch per market.**

## What we're building (agreed)

A daily "will the rate go up or down?" market on **Aave V3 borrow rates on Ethereum mainnet**. One small standalone
contract, deployed once per market:

- **USDC market** — bets in USDC on the Aave V3 USDC variable-borrow rate.
- **USDT market** — bets in USDT on the Aave V3 USDT variable-borrow rate.

Liquidity is ordinary bets: the team places courtesy bets, the same amount on Up and on Down each round, through the
same public `bet()` as everyone. Nothing fancy: 24h only, pool payouts, no LPs, no leverage, no liquidation. The page lives at **`/bet`**.

| Setting (each market) | Value |
|---|---|
| Chain | Ethereum mainnet (both markets) |
| Round length | 24h, one round per day, bets close 12:00 UTC |
| Team courtesy bet per side per round (an ordinary bet, not a setting) | 50 USDC / 50 USDT |
| Limit on bets, per side per round (all wallets combined, courtesy bets included) | **5,000** |
| Min bet | 1 |
| Fee | 3% of the losing pool, to the protocol multisig (`Admin.PROTOCOL_MULTISIG()`) |
| Aave rate-curve check | on |

Limit and min bet are owner settings; fee, token, Admin, rate source and the curve check are fixed at deploy.
Fees go to whichever multisig the protocol's Admin names when they are withdrawn, so they follow its rotations.
A round's limit is snapshotted when its first bet lands; min bet applies immediately.

**The markets launch separately.** Each is its own deployment with its own deploy tag; neither depends on the other, and
the page shows a market only once it is deployed. The bet token is a constructor argument: one market per token, no
modes. **No Krystals market:** KTK blocks transfers (and isn't on Ethereum mainnet), so it can't be escrowed; a KTK
market would need KTK transfers enabled first (then cap it at 50,000 KTK per side).

**Why mainnet, not Base:** a USDT rate adapter only exists on mainnet; mainnet's Aave pools are the deepest (hardest to
push); every backtest behind this design is on mainnet data; and prod's frontend only enables mainnet. Cost: user gas of
roughly $0.2–0.3 per bet and $0.1–0.2 per claim at 0.5 gwei (the first bet or claim in an hour's checkpoint window also
records the checkpoint, about 0.1M gas more), plus the keeper lambda's gas for the hours nobody else records.

## How a round works

- Round `T` = a 12:00 UTC timestamp. Betting is open during `[T − 24h, T)`; exactly one round is open at a time.
- **Day 1** = `[T, T + 24h)`, **Day 2** = `[T + 24h, T + 48h)`. Both start after betting closes.
- Question: is the **median hourly rate** of Day 2 higher than Day 1's? ("Will the Aave USDC borrow rate be higher on
  Friday than on Thursday?")
  - Up if `median2 − median1 ≥ 1bp`, Down if `≤ −1bp`, otherwise **tie → everyone refunded**.
  - **A missed checkpoint never voids a round (user, 2026-10-09: "We cannot fucking abandon rounds if the keeper
    misses a tick.").** Hour h's rate is the simple APR between the last recorded checkpoint at or before h and the
    first one after h. The cumulative index makes that the exact average rate over the stretch, so with every
    checkpoint recorded it is the hour's own rate, and a missed one makes the hours around it share the gap's
    average. Every day keeps its 24 rates; `filled1`/`filled2` count the hours that came from a longer stretch.
    - The stretch covering hour T may start before T (missed lock checkpoint), and the one covering T + 47h ends at
      the round's **closing checkpoint**, the first at or after T + 48h. A round settles once that exists: normally
      the 12:00 reading two days after lock; when that is missed, the next recorded hour (any claim, settle or poke
      inside a window records it, and the keeper does).
    - No checkpoint at all in [T, T + 48h]: one stretch covers all 48 hours, so the round ties.
    - **Dead-source escape:** if no closing checkpoint can be recorded for `READING_GRACE` (5 days after the round
      ends) and the source still reads unusable at settlement, the round refunds. While the source reads cleanly, a
      late round waits for the next window instead, so nobody can choose a refund by settling outside one.
    - So a round refunds only on a tie, a one-sided pool, an Aave rate-curve change, or a multi-day outage of the
      rate source itself. The price is precision, and steering by whoever records alone (see Known risks).
  - **Aave rate-curve change → everyone refunded.** Each checkpoint also reads the reserve's curve (kink, base rate,
    both slopes) and flags a change since the previous recorded checkpoint. A round counts every recorded checkpoint
    from T to T + 48h, plus the closing checkpoint when T + 48h was missed, so knowing in advance that governance or
    a risk steward will retune the curve is worthless. An unreadable curve counts as a change.
- Payout: winners split the whole pot pro rata. Each winner receives `stake × (W + L − fee) / W` with
  `fee = 3% × L` (W = winning pool, L = losing pool, courtesy bets included). The heavier side pays less per $1 and
  the lighter side more, which pulls bets toward balance; the multiple is final only at 12:00 UTC (no bet can be
  withdrawn, so pool weight can't be spoofed).
- Result is final once the window of `T + 48h` has closed (`T + 48h + 20min`) and the round has its closing
  checkpoint (normally T + 48h's own); automation (or anyone) settles, and each user claims their own payout.

Why these choices (backtests on hourly Aave mainnet data, `research/data/`):
- **Median of hourly rates** ignores short spikes. A large nightly Aave withdrawal skipping one night flips 1–3% of
  rounds under the median, against 26–79% under a plain daily average. A last-hour push is likewise neutralised.
- **Both days unknown at bet close.** If the strike were the betting day's (largely known) median, a trivial rule calls
  the winner 71–76% of the time, and the courtesy bets would pay for it. With both days unknown it is 51–53%.
- **Hourly index readings, not spot rate.** The spot borrow rate can be moved inside one transaction (flash loan); the
  cumulative index cannot.
- The swap protocol's reference rates stay on the cumulative index (TWAR): a hedge must pay what borrowers actually
  pay, spikes included. The median is right only for a win/lose payoff.

## Keeping the market up to date (no Chainlink)

- **Every interaction records the hour.** Each bet, claim, settlement and fee withdrawal first records this
  hour's checkpoint if it is due (first 20 minutes of the hour). It never reverts: a failing or malformed rate source
  just leaves the hour unrecorded.
- **The keeper lambda covers quiet hours.** `packages/lambdas/keeper` (every 15 minutes: prod :00/:15, dev :06 fall
  in the window) calls `poke()` when a checkpoint is due and a round is live or waits for its closing reading
  (one-sided rounds too), or when a round is waiting to settle. `poke()` never reverts; `checkpointDue()` /
  `dueRound()` tell the keeper (and the page) whether it would do anything, and the poke that records a round's
  closing reading also settles it.
- **Settlement:** claims settle their own round, and the keeper settles each round at ~12:30 UTC (13:xx when the
  12:00 reading was missed). A bet never settles anything.
- **Backtest** (USDC, 1,211 rounds 2023–2026; `bt_fill_rule.md`, every settlement re-checked against the contract's
  integer arithmetic, 0 mismatches). Both numbers, per lessons.md: what a keeper failure costs in wrong winners now
  against the rounds the old unknown-hours rule voided, as % of rounds with a winner on full data:
  - each hour missed independently 1 / 2 / 5% of the time: wrong winner **0.05 / 0.10 / 0.25%**, against 3 / 6 / 15%
    voided under the old rule;
  - one missed hour every day: **0.21%** wrong winner, against 12.7% voided;
  - one missed hour: 0.11% (was 6%); a 12-hour outage: 7% (was 83%); a 24-hour outage turns ~23% of decided rounds
    into ties (no information), with ~6% wrong winners.
  - Total refunds stay at the full-information 15.7–15.8% (genuine ties and curve changes) in every keeper scenario.
    Simply dropping missing hours would have paid the wrong side 6–8× as often as the gap fill.
- **The keeper is still needed at launch volumes.** Without it, rounds still resolve, but on fewer readings: with
  100 well-spread user transactions a day about 1.1% of decided rounds get the wrong winner (the old rule refunded
  86%), at 50 a day 2.5%. And a lone recorder can then sway close rounds (Known risks). Interactions are the safety
  net for keeper hiccups, not a replacement. Anyone can call `poke()` or `checkpoint()` too (the /bet page's "Update
  market").
- `dueRound` looks back a week, so `poke` settles rounds left unclaimed through an outage; anything older needs an
  explicit `settle(T)`.
- Gas (cold, incl. 21k base; measured on a real mainnet fork 2026-10-12, table in the mainnet fork test): bet
  ~97-100k, ~160-164k when it records the hour's checkpoint, a round's first bet ~158-161k; claim that settles ~427k
  (rates falling all day, the sort's worst case); poke checkpoint-only ~102k, settle-only ~314k, checkpoint + settle
  ~371k.
  Settlement gas does not grow with how late or idle a round is (a settle after 300 idle days measured within 10k
  of a prompt one). The keeper floors `poke`'s gas limit at 800k near hour boundaries and 12:20 UTC (an estimate
  taken just before can miss the work, now including a round that the next hour's checkpoint closes).

## Liquidity: courtesy bets

- There is no seed in the contract. The team places courtesy bets from any account, e.g. 50 Up and 50 Down on each
  round, with the same public `bet()` as everyone (`pnpm run deploy updown … --action seed --amount 50` does both).
  They are stakes like any other: they count against the per-side limit and are paid like any other.
- A round with nothing on one side refunds everyone, so a round with courtesy bets on both sides always has two sides.
- An equal bet on both sides loses at most one side's stake per round: the winning side's stake returns at least
  itself (`stake × (W + L − fee) / W ≥ stake`, since `L ≥ fee`), the losing side's is lost.
- The owner holds no funds. Ownership still cannot be renounced: pause and settings need an owner.

### Accounting

- **What the contract holds**, in token units: users' stakes in pending rounds, payouts owed on settled rounds until
  claimed, and `feesAccrued` (fees not yet withdrawn to `Admin.PROTOCOL_MULTISIG()`).
- **Every state change emits an event:** `BetPlaced`, `RoundStarted` (the cap snapshotted), `RoundSettled` (outcome,
  medians, pools, `fee`, curve flag, filled hours), `Claimed`, `FeesWithdrawn` (amount), `SettingsUpdated`, and
  `Checkpointed` for checkpoint links and `lastHour`. `feesAccrued` rebuilds from logs alone: each `RoundSettled.fee`
  adds, each `FeesWithdrawn.amount` takes it back to 0.
- **Rounding dust:** winner payouts round down, so the contract can hold a few base units more than it owes, less than
  one per winning stake. It stays there (no sweep); the `@dev` notes say so.
- **Invariant test** (`test-foundry/updown/RateUpDownInvariant.t.sol`): a handler bets on both sides from several
  users (and courtesy bets, one user on both sides), warps in and out of checkpoint windows (idle stretches, missed
  hours, source outages past the grace), runs a keeper that misses some ticks, pokes, settles, claims, changes
  settings, pauses and withdraws fees. After every call: (1) the token balance equals fees + users' pending stakes +
  unclaimed payouts + dust, with dust at most one base unit per winning payout rounded down so far; (2) rebuilding
  feesAccrued from the recorded logs gives exactly the storage value.

## Tokens

- **USDC / USDT:** stakes held by the market, payouts transferred. `SafeERC20` covers USDT's missing
  return values; a deposit that arrives short (USDT's dormant fee switch) is rejected so the books can't drift; the
  page resets a non-zero USDT allowance before raising it. Claims are pull-based, so a blacklisted address only blocks
  its own claim.
- Any plain ERC20 works the same way; there is no special token mode (the earlier burn/mint mode for Krystals was
  removed, user 2026-10-09: "this shouldn't be a mode").

## Contract: `RateUpDown` (standalone, ~730 lines with NatSpec)

Constructor: `token, source, checkCurve, feeBps, admin, initialOwner, maxPerSide, minBet`.
`source` is the `CumulativeIndexBorrowAave` adapter read directly (never via an `Upgradable*` wrapper):
`CumulativeIndexBorrowAave_aave_v3_usdc_borrow` / `_usdt_borrow` in `deployments/mainnet`. `admin` is the protocol's
`Admin` (`deployments/mainnet/Admin.json`, `0x270C1E07Bb33a57B2081012DeB9ba00b40268999`). The constructor calls its
`PROTOCOL_MULTISIG()` and reverts if that is zero, so an address that is not an Admin cannot be deployed with.

Functions:
- `checkpoint()` — anyone, once per hour in its first 20 minutes. Stores `(timestamp, index, curveChanged, prevGap,
  nextGap)` in one slot: the gaps link each recorded checkpoint to the one before and after it (hours), so settlement
  finds the stretch around any missed hour in O(1) however long the market sat idle; `lastHour` is the latest
  recorded hour. Reverts on an invalid read or an index below the previous stored one, or above 2^160 − 1. The
  constructor records a **genesis checkpoint** for the deploy hour, which floors every later index and gives every
  later checkpoint a predecessor. Every state-changing call below does the same first, without reverting.
- `poke()` — anyone (the keeper): records the hour's checkpoint if due and settles one waiting round. Never reverts;
  `checkpointDue()` / `dueRound()` say whether it would do anything.
- `bet(uint256 round, bool up, uint256 amount)` — into the open round, which the caller names: a transaction that
  mines after betting closes reverts (`RoundNotOpen`) instead of joining the next round at pools nobody saw. A
  round's first bet starts it and snapshots its cap; every bet enforces `minBet` and the per-side limit (all bets
  count). A bet never settles anything.
- `settle(T)` — anyone, idempotent, after `T + 48h + 20min` (`TooEarly` before) and once the round has its closing
  checkpoint (`AwaitingReading` otherwise; a call inside any hour's window records it first). Past `READING_GRACE`
  (5 days after the round ends) with the source still unusable, it refunds instead. Computes each day's median of
  its 24 gap-filled hourly rates, records Up/Down/Tie/Refund (whether the curve changed, `filled1`/`filled2`: how
  many hours of each day came from a gap), accrues the fee, emits `RoundSettled`.
- `claim(T)` / `claimMany(T[])` — settles if needed, then pays the caller. `claimMany` skips rounds already claimed or
  not bet in.
- Owner: `setSettings(maxPerSide, minBet)`, `pause/unpause` (blocks new bets only). Anyone:
  `withdrawFees`, which pays `Admin.PROTOCOL_MULTISIG()` read at that moment (it follows the Admin's 3-day timelocked
  multisig rotation, like the protocol fee and the market-creation fee). It is the only call that reads Admin: bets,
  claims, settlement and `poke` work even if Admin breaks.
- Views: open round, round state and pools, a user's stakes, payout preview, `checkpoints(hour)`, `lastHour`,
  `hourlyRates(T)` (the 48 rates as settlement uses them, how many are known so far, filled1/filled2, the curve
  flag), `dueRound`, `checkpointDue`, `feesAccrued`, `curveHash`, `READING_GRACE`.

Invariants (1 is fuzzed in `RateUpDownInvariant.t.sol`, together with the log check listed under Accounting; 2–4 are
unit-tested in `RateUpDown.t.sol`: `testFuzz_courtesyBoundAndConservation`, the tie, one-sided and
dead-source refund tests, `test_settingsApplyFromNextRound`, `test_betAtLockGoesToNextRound`,
`test_pauseBlocksBetsOnly`):
1. Contract balance = users' stakes in pending rounds + unclaimed payouts + accrued fees + rounding dust.
2. Per round: claims + refunds + fee ≤ total pot.
3. A refund pays exactly the user's own stake.
4. Pools are frozen from `T`; nothing privileged can change a round's outcome after betting closes.

## Steps

- [x] **Contract** — `contracts/updown/RateUpDown.sol` (BUSL-1.1, 0.8.34). Out of bug-bounty scope like `fixedrate/`
      (`contracts/updown/**`, `test-foundry/updown/**` excluded in `bounty/bounty.config.ts`).
- [x] **Tests** — `test-foundry/updown/`: `RateUpDown.t.sol` 99 unit/fuzz tests (`RateUpDownTest` 83 and the curve
      suite `RateUpDownCurveTest` 16: lifecycle, payouts, ties, refunds, courtesy bets on both sides (payout on Up,
      Down, Tie and Refund; counted toward the cap), the gap fill against a reference, missed ticks never refunding,
      the closing checkpoint and the dead-source escape, gas independent of lateness and idleness, a gas-burning dead
      source, rate-curve refund incl. fail-closed, automation, short-deposit guard, fees to the current Admin
      multisig), `RateUpDownInvariant.t.sol` 2 solvency/fee invariants, and the 8 mainnet fork tests (self-skip
      without an RPC).
- [x] **Reviews** — adversarial review (4 lenses, PoC-verified) plus reviews of each fix round; no critical/high
      findings outstanding.
- [x] **Self-healing (user, 2026-10-07: "I don't want complicated overhead with Chainlink... self heal if a
      checkpoint is missed")** — Chainlink interface removed; interactions record checkpoints; `poke()`; missed-hour
      bounds rule; review fixes (curve change before checkpoint T refunds,
      low-level reads never revert), week-long settle lookback, `bet(round, …)`, no token modes. 68 tests incl. an
      omission-never-flips fuzz and a reference-sort fuzz; every new guard mutation-checked.
- [x] **Fees to the protocol multisig (user, 2026-10-09: "Admin protocol is perfect")** — the immutable `TREASURY`
      became `ADMIN`, the protocol's Admin; `withdrawFees` pays `Admin.PROTOCOL_MULTISIG()` read at withdrawal, so a
      multisig rotation (e.g. the deployer EOA to a Safe) needs no redeploy. Tests run on a real Admin: a rotation
      redirects fees, an Admin with no multisig or a non-Admin address fails the deploy, a zero answer blocks only
      `withdrawFees`, and a reverting Admin blocks nothing else.
- [x] **Missed ticks never void a round (user, 2026-10-09: "We cannot fucking abandon rounds if the keeper misses a
      tick." and "be sure we are emitting events to track this and do proper accounting and review")** — the
      unknown-hours rule (`dayMedian` ranges,
      `MIN_READINGS`, "too close to call" refunds) is replaced by the gap fill: checkpoints store prev/next gaps, a
      genesis checkpoint at deploy, settlement waits for the closing checkpoint (`AwaitingReading`), view
      `hourlyRates`, `READING_GRACE` for a dead source; `missing1/2` became `filled1/2`; the invariant test. Keeper:
      pokes for closing readings (one-sided rounds too), the missed-hour alert. Done: contract,
      Forge tests, deploy script, keeper, /bet page (gap-fill spec §5: `hourlyRates` reads, gap-filled hours, rounds
      awaiting their closing reading, the no-reading tie). Fork test passes against a real mainnet RPC (8/8), gas table re-measured there.
- [x] **No seed: courtesy bets (user, 2026-10-12)** — `depositSeed` / `withdrawSeed`, `seedPerSide`, `seedBalance`,
      `seedInRounds`, `Round.seed`, `SeedReturned` and the seed-short settle loop removed; liquidity is ordinary bets
      (the team bets both sides). Constructor and `setSettings` lose `seedPerSide`; `RoundStarted(round, maxPerSide)`,
      `RoundSettled` without `seedPayout`. Keeper: seed reads, the low-seed alert and
      `KEEPER_RATE_UPDOWN_SEED_WARN_ROUNDS` removed (automated courtesy betting is a later keeper PR). /bet: seed copy
      and the first-bet settle gas headroom removed. The `updown` task's `--action seed --amount n` bets n Up and n
      Down from the signer. Runtime size 11,197 B (EIP-170 margin 13,379 B). Fork test re-run on a real mainnet RPC
      (8/8), gas table re-measured. The abandoned mainnet USDC market's records were removed from the branch.
- [x] **Keeper lambda** — `packages/lambdas/keeper` task that pokes the configured markets (go-live steps in its
      TODO.md).
- [x] **Deploy scripts** — `deploy/updown/` (in no network's deploy paths), one script per market, tags
      `RateUpDownUSDC` / `RateUpDownUSDT`, run explicitly with `--deploy-scripts deploy/updown --tags …`.
- [x] **Mainnet fork test** — live adapters, curve read, USDC and USDT stakes, poke-driven and self-healing rounds,
      gas profiles. Run before deploy with `MAINNET_FORK_RPC_URL=<mainnet rpc> [MAINNET_FORK_BLOCK=<n>] forge test
      --match-contract RateUpDownMainnetFork --isolate -vv` (CI has no RPC; it self-skips). Not yet run on real mainnet.
- [x] **Frontend `/bet`** — predict-card style: question with real dates, countdown, Up/Down weight bar, live
      multiples ("at current pools — final at 12:00 UTC"), payout preview including your own bet, measuring rounds with
      live medians, the range each day could still end in, and gap-filled hours, results with refund reasons, my bets
      + claim, "Update market", explainer. A market is listed once it is in `deployedContracts` and its `deployBlock`
      is set in `utils/rateUpDown/markets.ts`; until then /bet is not advertised.
- [ ] **Testnet dry run** (sepolia: kUSD + a dedicated mock index, curve check off) with the keeper lambda.
- [ ] **Launch, per market:** deploy → verify on Etherscan → courtesy bets on the open round (50 each side) → add it to the keeper lambda →
      transfer ownership to the multisig if needed → commit the chain-1 `deployedContracts` entries. Legal check before
      opening to the public.

## Watch after launch

- One wallet winning steadily alongside large Aave deposits/withdrawals around round windows → pause new bets and
  lower the limit.
- Keeper wallet ETH balance and missed hours: `filled1`/`filled2` on settled rounds (the settlement message shows
  them), and the keeper's missed-hour warning, which fires in the first run after any hour a round needed went
  unrecorded. Fix keeper outages in hours, not days: missed hours are the only lever for steering a round.
- Courtesy bets: place them on every round until the keeper does it (later keeper PR). Their P&L per round is the
  courtesy account's claims less its stakes: it loses when the crowd backs the winner; a steady loss means the
  courtesy bets are paying informed bettors.
- USDT has no backtest yet (only USDC panels exist); backfill and re-check tie rates and predictability.

## Out of scope (MVP)

Rounds shorter than 24h; partial-win payouts; LP vault; rate-dependent limits; indexer tables and leaderboard;
Krystals market or rewards; other rates or chains.

## Known risks accepted

- Someone holding millions in stablecoins can still sway some rounds by holding a position for a full day (the
  per-side limit bounds what they can take; one push touches two rounds).
- A bad-high index reading from the adapter would make every later checkpoint be refused. Rounds still running when
  it lands never get their closing checkpoint, so they refund 5 days after they end (`READING_GRACE`, while the
  source still reads unusable); funds stay claimable and bets and claims keep working. Recovery is pause + redeploy.
- **Steering by omission is the price of never voiding a round.** Whoever records checkpoints when nobody else does
  chooses which hours get merged, and can sway some rounds (the old rule only let them void rounds). Backtest
  (`bt_fill_rule.md`, an all-knowing adversary deciding fill or skip for each hour the keeper missed): an opposite
  winner in 0.05 / 0.11 / 0.28% of decided rounds at 1 / 2 / 5% of hours missed and 1.1% across a 4-hour outage, at
  most 0.03 / 0.03 / 0.08 / 0.3 points more than the gap fill gives unaided; choosing the minute too adds ≤ 0.08
  points. The flippable rounds are a few dozen very volatile ones (median reference move 11bp), not close calls.
  With the keeper down for a whole round and nobody else using the market, a lone recorder could flip about a third
  of decided rounds and force a tie on another third (a lower bound; the old rule let them void those). The
  defence: a healthy keeper, the missed-hour alert (an outage gets fixed in hours), and "Update market" on /bet.
- When T + 48h is missed, the round settles at its first later checkpoint; with the keeper up that is T + 49h. A
  missed T makes Day 1's first stretch start before lock (≤ 1h known with the keeper up), measured as no worse than
  a mid-round miss (0.10% opposite for one missed hour).
- Checkpoint timing: whoever transacts first in an hour's 20-minute window fixes that hour's timestamp. With the
  keeper recording at ~:00:15–:00:30 that leeway is seconds; with no keeper it is up to 20 minutes, which in
  volatile periods could have flipped ~1% of rounds (backtest). Another reason to keep the keeper running.
- Every source or curve read is capped at `READ_GAS` (1M; a real read costs 10–30k), so a dead rate source that burns
  all the gas it is given (instead of reverting) costs at most about 1M per read: poke about 2.2M, a claim about 1.3M
  (2.3M inside a window), all far under the 16.78M
  per-transaction cap. Starving a read still cannot force a dead-source refund (the caller is left too little gas to
  settle).
- Fees go to whichever multisig the Admin names at withdrawal. The Admin itself is fixed at deploy (a new Admin
  contract means redeploying the market). An Admin that reverts or answers zero holds up `withdrawFees` only; the fees
  stay in `feesAccrued` until it answers.
- Pool odds are final only at 12:00 UTC; the page labels the multiple "at current pools".
- Needs a legal view before opening to the public.
