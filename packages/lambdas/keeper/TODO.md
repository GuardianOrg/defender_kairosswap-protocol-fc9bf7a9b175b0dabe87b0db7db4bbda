# Keeper Lambda — Remaining Work

Status as of branch `claude/plan-keep-function-05v74`, commit `3a930b9`.

Code is complete and builds cleanly. This is the punch list to actually ship it.

---

## ⚠️ Before prod go-live

- [ ] **Point the indexer at PROD.** The keeper's `INDEXER_URL` defaults to the
  **dev** indexer (`https://idxdev.kairosswap.com/graphql`, see `config.ts`) and
  the dev secret is set to it. Before/at the prod deploy, set `INDEXER_URL` in the
  `kairos/lambda/keeper/prod` secret to the **prod** indexer endpoint — otherwise
  prod settlement reads dev swap data.

---

## RateUpDown upkeep (`rate_updown.ts`): go-live

The keeper calls `poke()` on each RateUpDown market: the daily "will the Aave borrow
rate go up or down?" markets on Ethereum mainnet, USDC and USDT, each its own
contract. It records the hourly checkpoint while a round is live and settles rounds
once they are due. No Chainlink. The markets heal themselves: every bet, claim,
settlement and fee withdrawal records the hour's checkpoint first. The keeper covers
quiet hours and settles promptly, so the markets run with or without it.

Per market and run it reads the latest block, `openRound()`, `checkpointDue()`,
`dueRound()`, `lastHour()` and `getRound()` of the open round, the three before it and the
seven older rounds the sweep covers (eth_calls only). It pokes when a round is due
for settlement, or when the hour's checkpoint is due and either a round is live
(started, still pending, and not one-sided: a round whose betting closed with one
side empty can only refund, so it gets no hourly checkpoints) or a round waits for
its closing reading (the first checkpoint at or after its T + 48h, which every round
needs to settle, one-sided ones too). An idle market costs no gas. The RateUpDown
step runs for every chain before any chain's SwapCore tasks, so a slow chain or a
Lambda timeout in the settler cannot starve it.

- [x] **Deploy the market(s)** with `packages/hardhat/deploy/updown` (tags
  `RateUpDownUSDC` / `RateUpDownUSDT`). Done 2026-10-12: RateUpDownUSDC
  `0xCc05fAc305e63E0eC9Eb2a893Dc3952533dfe18f`, RateUpDownUSDT
  `0x8936F4fab770887CFB1658CfBf95a25D6b4f86a1`.
- [x] **Add each address** to `RATE_UPDOWN_MARKETS.mainnet` in `constants.ts`, with
  a comment naming the market, and redeploy the keeper. (Both added; the redeploy
  is still to do.) To skip the code change,
  set `KEEPER_RATE_UPDOWN_MARKETS="mainnet:0x…,mainnet:0x…"` on the function or in
  the `kairos/lambda/keeper/prod` secret instead. The override replaces the
  constants for every network. Each invalid entry is dropped and posts a Slack
  error every run until it is fixed.
- [ ] **Make the RateUpDown upkeep run on mainnet in prod.** Pick one:
  - `KEEPER_RATE_UPDOWN_CHAINS=mainnet` (function env var). The RateUpDown upkeep
    then runs on mainnet only, and `KEEPER_CHAINS` stays as it is. Use this unless
    the mainnet SwapCore tasks should start now too.
  - Or add `mainnet` to `KEEPER_CHAINS` (`KEEPER_RATE_UPDOWN_CHAINS` unset). This
    ALSO turns on the SwapCore tasks on mainnet: ring pokes, swap settlement and
    stale-index updates against the mainnet SwapCore. The task toggles
    (`KEEPER_SETTLEMENT_ENABLED` etc.) are global, so they cannot be limited to one
    chain. Settlement reads `INDEXER_URL`, so resolve the "Point the indexer at PROD"
    item at the top first.

  Check what prod has today (code default for `KEEPER_CHAINS`: `base,sepolia`):
  ```bash
  aws lambda get-function-configuration --function-name prod-keeper \
    --profile kairos --region us-east-1 \
    --query 'Environment.Variables.[KEEPER_CHAINS,KEEPER_RATE_UPDOWN_CHAINS]'
  ```
  deploy.sh's default `merge` mode keeps both across deploys. If prod has markets on
  a network the upkeep does not run on, every run posts a Slack error saying so (a
  CloudWatch warning in dev, which reads the same constants but runs base,sepolia).
- [ ] **Where a setting lives.** Any variable can also be set in the
  `kairos/lambda/keeper/prod` secret. A non-empty secret value OVERRIDES the function
  env var of the same name (`initializeSecrets` copies the secret over
  `process.env`). Secrets are cached for the life of a warm container, so a secret
  edit applies on the next cold start (redeploy, or touch the function config, to
  force one), and emptying a secret value does not clear it from a warm container.
  Check `KEEPER_CHAINS` and the `KEEPER_RATE_UPDOWN_*` variables in both places.
- [ ] **`ETH_NODE_URL_MAINNET`** must be in the prod keeper secret. Without it the
  keeper falls back to Alchemy or public RPCs, with an RPC-fallback Slack warning.
- [ ] **Courtesy bets stay manual for now.** Liquidity is ordinary bets: the team
  bets the same amount on Up and Down each round from any account (`pnpm run deploy
  updown --action seed --amount 50`, see the deploy script's NEXT STEPS). The keeper
  does not bet; automating the courtesy bets is a later keeper PR.
- [ ] **Fund the keeper wallet on mainnet and set its own alert threshold.** It is the
  same KMS address on every chain. Gas per live market, measured on a local chain with
  stand-in contracts (real Aave reads cost a little more), with the gap-fill change's
  deltas (measured on mocks) applied until the fork table is re-measured on a real RPC:
  - about 1 checkpoint poke per hour, skipped when a user's bet or claim already
    recorded it: 76–96k gas each (about 6k more than before the gap-fill change:
    each record also links the previous checkpoint to it);
  - 1 settlement per day: about 285–365k gas depending on how the hourly rates sort
    (see the table in `test-foundry/updown/RateUpDownMainnetFork.t.sol`; it does not
    grow with how late or idle the round is), about 37k more when it also records
    that hour's checkpoint.

  That is roughly 2.1–2.7M gas per market per day (about 0.17M more than before the
  gap-fill change), about 5M for USDC + USDT. The shared `sendTransaction` pays a
  legacy `gasPrice` of 1.2 × `maxFeePerGas`, about 2.4× the base fee: at a 1 gwei
  base fee that is about 0.012 ETH a day for both markets, at 5 gwei about 0.06 ETH.
  A node accepts a transaction only when the wallet holds gasLimit × gasPrice. A
  settlement's limit is up to about 520k (an 800k floor applies only within 2 minutes
  before an hour or before 12:20 UTC), so in a 50 gwei base-fee spike (about 121 gwei
  paid) the wallet needs about 0.07–0.1 ETH on hand. Set
  **`KEEPER_LOW_BALANCE_ETH_MAINNET=0.1`** (falls back to `KEEPER_LOW_BALANCE_ETH`,
  default 0.01, which is too low for mainnet) and fund at least 0.3 ETH. Mainnet
  SwapCore tasks, if turned on, spend from the same wallet.
- [ ] **Dry run in dev first.** Dev has contract writes disabled. CloudWatch shows a
  `--- RateUpDown Upkeep (<network>) ---` block with each market's decision. A
  would-be settlement posts one Slack DRY RUN card per round (in the first run in
  which it can settle: after 12:20 UTC, or in the 13:00 window when the poke itself
  would record the round's closing reading); would-be checkpoints and sweeps stay in
  CloudWatch, and so do missed hours (the dry-run keeper records none). Point dev at the Sepolia dry-run market with
  `KEEPER_RATE_UPDOWN_MARKETS=sepolia:0x…`.
- [ ] **After go-live,** watch for the daily settlement Slack message. It gives the
  outcome, both medians, the pools, the fee, and how many hours were filled from gaps.

**Schedule and missed hours.** An hour's checkpoint can only be recorded in the
first 20 minutes of that UTC hour. Prod runs at :00/:15/:30/:45, so it gets two tries
per window (:00 and :15). The contract's views run at the latest block, so the :00
run, which usually starts before the hour's first block, waits for that block (up to
36 s) before reading. Dev runs at :06/:21/:36/:51, so it gets one try (:06). A missed
hour never voids a round. Hour h's rate is the simple APR between the last recorded
checkpoint at or before h and the first one after it, which the cumulative index
makes the exact average rate across the gap, so the hours around a missed checkpoint
share that average and every day keeps its 24 rates. A round settles once it has its
closing checkpoint, the first at or after T + 48h: normally 12:00 two days after
lock, the next recorded hour when that one is missed (the keeper records it, and the
poke that does also settles the round). A round refunds only on a tie, a one-sided
pool, an Aave rate-curve change, or a rate source that gives no usable reading for
5 days after the round ends. The price is precision, and steering: when only one
party records checkpoints, it chooses which hours get merged and can sway close
rounds (backtest: a wrong winner in 0.05 / 0.10 / 0.25% of decided rounds at 1 / 2 /
5% of hours missed, against 3 / 6 / 15% of rounds refunded under the old rule). So
keep the keeper healthy; the missed-hour alert below is there to catch it.

**Alerts.**
- Routine checkpoints are logged to CloudWatch only. Settlements post to Slack with
  the outcome, the pools and fee, and how many hours were filled from gaps (with a ⚠️
  when any were).
- A checkpoint nobody can record (the index source reads invalid inside the window)
  posts an error.
- Once an hour, in the first run after the window closes (prod :30, dev :21), the
  keeper checks the hour's checkpoint, whoever recorded it:
  - **Missed hour** (Slack warning): nobody recorded it although a round needed it (a
    two-sided round running through that hour, or any round waiting for its closing
    reading). The message names the rounds whose hours around it are filled from the
    gap and those still waiting. Check that the keeper ran in that window; if a
    "cannot be recorded" error was posted for the hour, the rate source is the cause.
    One-sided rounds get no hourly checkpoints by design and the open round does not
    use the hour, so neither triggers it. Dry run: CloudWatch only.
  - **Curve change** (error): it flags an Aave rate-curve change; the message names
    the rounds that will refund. Two recorded checkpoints in a row flagged mean the
    curve is unreadable: the contract fails closed and every round refunds until it
    reads again. The message says so and suggests pausing new bets.
- These once-an-hour checks assume the 15-minute schedule (`RUN_INTERVAL_SEC` in
  `rate_updown_plan.ts`).

**Settlement horizon.** `dueRound()` looks at the latest settleable round and the six
before it (the contract's `SETTLE_LOOKBACK` = 7, about a week), so `poke()` catches up
after an outage on its own. As a backstop, in the same hourly slot the keeper sweeps
rounds back to 10 days before the open round and calls `settle(t)` on up to 3 started
rounds still pending (oldest first) that can settle: closed, or past the 5-day grace
(a round past it whose source reads cleanly still waits for its closing reading,
which is logged, not alerted). A round older than that stays pending
until someone claims it (`claim(t)` settles its own round) or calls `settle(t)`,
which anyone can do. To find them, list `RoundStarted` events without a matching
`RoundSettled`:
```bash
cast logs --rpc-url "$ETH_NODE_URL_MAINNET" --address <market> --from-block <deploy block> \
  'RoundStarted(uint256 indexed round, uint256 maxPerSide)'
cast logs --rpc-url "$ETH_NODE_URL_MAINNET" --address <market> --from-block <deploy block> \
  'RoundSettled(uint256 indexed round, uint8, uint256, uint256, uint256, uint256, uint256, bool, uint256, uint256)'
```
`feesAccrued` rebuilds from logs alone: each `RoundSettled` adds its `fee`, and
`FeesWithdrawn` carries the amount it paid out (feesAccrued is 0 after it).

---

## Order book upkeep (`orderbook.ts`): go-live

The rate order books (`packages/hardhat/contracts/rateorderbook`: Aave and Compound on a
cumulative index, Hyperliquid funding) run one daily series each. Someone has to finalize
a series once it ends, open the next one, and, on the cumulative books, record the band
checkpoints a new series is centred on (one 12–48h old). All of it is open to anyone; this
pass does it, last, after the SwapCore tasks.

Per book and run it reads the schedule (`seriesSpacing`, `expiryOffset`, `seriesLength`,
`cutoff`), `paused()`, `getSeries` for the last 8 ended series and the openable ones, and
`latestCheckpoint()` on a cumulative book (eth_calls only). Then it opens every openable
series with trading time left, finalizes ended ones, and pokes a checkpoint every
`KEEPER_ORDERBOOK_CHECKPOINT_HOURS` (6) unless it just opened a series, which records one.
Each write is preflighted; a revert ("hour not reported yet", "no band checkpoint") is
logged and not sent. Slack hears of an open or finalize, and gets an error when a series
is still unopened 30 min after it could open, or unfinalized 2h after expiry (once each).
It doesn't clean expired orders: scanning order ids would cost ~150k reads a day, and the
app cleans the ones a trade would hit.

Timing: Aave and Compound finalize and reopen on the first run after 00:00 UTC. The
funding book waits for the 00:00 hour's funding report (~00:02), so prod (:00 run) opens
it at :15, dev (:06) at once.

- [ ] **Deploy the books on Base** (`packages/hardhat/deploy/rateorderbook`), and the CRE
  funding feed before the funding book (until it reports, that book logs "not yet").
- [ ] **List them in the dev keeper's secret:** `KEEPER_ORDERBOOKS=base:0x…,base:0x…,base:0x…`
  (it replaces constants.ts `ORDER_BOOKS`, empty until then). Base must be in
  `NETWORK_CONFIGS`; the pass runs on each network with a book listed, whatever
  `KEEPER_CHAINS` says.
- [ ] **Dry run first:** with contract writes disabled, check the logs show the planned
  opens and finalizes ("WOULD send"), then enable writes. A would-be open or finalize posts one
  Slack DRY RUN card, in the first run after it became due; checkpoints and repeats stay in
  CloudWatch. A fresh book's opens show only after a real checkpoint: run `orderbook-keep` once
  by hand, and the first open is due at least 12h later.
- [ ] **Retire a book** by removing it from the list. A paused book raises no "still not open"
  alert and still finalizes, but it keeps recording checkpoints (about 4 a day) until unlisted.
- `KEEPER_ORDERBOOK_ENABLED=false` switches the pass off; a typo also switches it off and
  alerts.

---

## Blockers (must do before first deploy)

- [ ] **Create AWS Secrets Manager secret** `kairos/lambda/keeper/dev`
  ```bash
  aws secretsmanager create-secret \
    --profile kairos \
    --region us-east-1 \
    --name kairos/lambda/keeper/dev \
    --secret-string '{
      "INSECURE_TEST_SEED": "<same 12/24-word mnemonic as crank_oracles>",
      "ETH_NODE_URL_BASE": "<base mainnet rpc url>",
      "SLACK_WEBHOOK_URL": "<optional — for error alerts>"
    }'
  ```
  Also create `kairos/lambda/keeper/prod` when ready for production.

- [ ] **Derive keeper wallet address** and fund it with Base ETH for gas
  - HD path: `m/44'/60'/0'/0/1` (crank uses `/0`, keeper uses `/1`)
  - Quick way to derive: run `keeper.ts` locally once — the handler logs `Keeper wallet: 0x...` at startup
  - Initial funding: ~0.01 ETH on Base should last a long time
  - Handler hard-exits on zero balance (`keeper.ts:70-73`) so this must be done before first invocation

- [ ] **Populate `VIEWS_CONTRACTS.base`** in `keeper/constants.ts:12`
  - Needs the deployed address of `Views.sol`
  - **Fallback**: if left empty, `stale_index.ts` falls back to per-market `getOracleIndexData` RPC calls — still works, just slower. Acceptable to ship without this if Views isn't deployed yet.

---

## Recommended before first deploy

- [ ] **Run keeper locally against dev infrastructure** to shake out bugs
  ```bash
  cd packages/lambdas/keeper
  export SECRET_NAME=kairos/lambda/keeper/dev
  export ENVIRONMENT=dev
  npm run build && node dist/keeper.js
  ```
  Things to watch for on first local run:
  - Does the indexer GraphQL query (`swapss` with `where: { chain: "base", status: "open" }`) return data? Schema was inferred from `ponder.schema.ts` — verify the field name is actually `swapss` (plural) not `swaps`
  - Does `markets(bytes32)` decode correctly with our human-readable ABI? The tuple struct is complex
  - Does `getPoolMetrics` return sensible numbers
  - Does `viewAllOracleIndexes` work if Views is deployed, or does it hit the fallback path cleanly

- [ ] **Verify the indexer GraphQL query pattern**
  - Current query in `indexer_client.ts:18-36` assumes entity is `swapss`
  - Hit the indexer URL manually with a curl/Postman request to confirm before deploying

- [ ] **Add a dry-run mode** (env var `KEEPER_DRY_RUN=true`) that skips all `sendTransaction` calls and just logs what would be settled/updated
  - Useful for first production run without risking unwanted state changes
  - Single-line change in `settler.ts` and `stale_index.ts`

- [ ] **Start with conservative thresholds**
  - `KEEPER_MAX_UNSETTLED_HOURS=48` (not 168) — will reveal whether there's a pile of stale unsettled swaps
  - `KEEPER_POOL_HEALTH_PCT=25` (not 10) — don't settle aggressively on first run
  - `KEEPER_MAX_STALE_HOURS=12` (not 6) — initial safety net, not primary update path
  - Can tighten later after observing behavior

- [ ] **Sanity-check batch gas scaling** in `settler.ts:155`
  - Current fallback: `500_000n + 200_000n * batch.length`
  - Run a small manual `makePayment([swapId])` to get real gas used per swap, then tune
  - Ethers gas estimation will be used first anyway, fallback only triggers if estimation fails

---

## Deployment steps

- [ ] **Deploy crank_oracles first** with the new esbuild pipeline
  ```bash
  cd packages/lambdas/crank_oracles
  ./deploy/deploy.sh dev
  ```
  - This is a zero-behavior-change refactor (same code, new build system)
  - If it breaks, roll back the whole branch — don't ship keeper on top of a broken crank

- [ ] **Verify crank_oracles still runs correctly** post-migration
  - Check CloudWatch logs for next few invocations
  - Verify rate updates, rate index updates, and TWAR cranks all still happen
  - Compare against previous invocation logs for regressions

- [ ] **Deploy keeper to dev**
  ```bash
  cd packages/lambdas/keeper
  ./deploy/deploy.sh dev
  ```

- [ ] **Monitor first keeper invocation in CloudWatch**
  - `/aws/lambda/dev-keeper` log group
  - Check: wallet balance logged, indexer query succeeded, no uncaught errors
  - First invocation should run within 15 min of deploy

- [ ] **Verify the EventBridge schedule exists**
  ```bash
  aws scheduler get-schedule --name dev-keeper-schedule --profile kairos --region us-east-1
  ```

- [ ] **Deploy keeper to prod** once dev has run clean for 24+ hours
  - Create `kairos/lambda/keeper/prod` secret
  - Fund prod keeper wallet (different derivation? or same seed, different env secret?)
  - `./deploy/deploy.sh prod`

---

## Post-deploy verification

- [ ] **Watch for first settlement**
  - Query indexer for status=expired swaps
  - Confirm the `closedTimestamp` matches when keeper ran
  - Verify `settlementPayouts[swapId]` on-chain matches indexer data

- [ ] **Watch for first stale index update**
  - Inject a stale oracle by waiting for one to age out, OR tighten `KEEPER_MAX_STALE_HOURS` temporarily
  - Confirm `updateMarketRateIndex` tx fires and `rateIndex.lastUpdates[oracle]` advances

- [ ] **Set up CloudWatch alarms** (optional but recommended)
  - Error rate > 0 per hour
  - Duration > 250s (approaching 300s timeout)
  - Match the alarms crank_oracles uses

- [ ] **Document keeper wallet address** in internal docs / runbook
  - Operators need to know to top up gas periodically
  - Consider adding a low-balance alert (balance < 0.001 ETH → Slack warning)

---

## Nice-to-haves (not blocking)

- [ ] **Pagination for indexer query** — current query has `limit: 1000` with a warning log if totalCount exceeds it. At scale, implement proper cursor-based pagination.

- [ ] **Dedup shared utilities** — logger/secretsManager files still exist in `crank_oracles/util/` as legacy. Delete them and confirm nothing imports from there.

- [ ] **Wallet balance telemetry** — log balance delta per run so we can track gas consumption over time

- [ ] **Metric: swaps settled per run** — CloudWatch EMF log for dashboarding

- [ ] **Add unit tests** — at minimum for `filterExpiredSwaps`, `groupByMarket`, and the pool health threshold calculation in `settler.ts`

- [ ] **Consider TypeScript KMS signer** — only if/when the keeper needs to call permissioned functions. Currently gas-only hot wallet is fine.

---

## Reference

**Files changed on this branch:**
- `packages/lambdas/shared/` — new shared utilities
- `packages/lambdas/crank_oracles/` — migrated to esbuild, uses shared imports
- `packages/lambdas/keeper/` — new lambda

**Key config env vars** (all optional, have defaults):
- `KEEPER_CHAINS=base,sepolia` (replaces the old single-network `KEEPER_NETWORK`, still honored as a fallback)
- `KEEPER_LOW_BALANCE_ETH=0.01`
- `KEEPER_POOL_HEALTH_PCT=10`
- `KEEPER_MAX_UNSETTLED_HOURS=168`
- `KEEPER_MAX_BATCH_SIZE=20`
- `KEEPER_MAX_STALE_HOURS=6`
- `KEEPER_ORACLE_WHITELIST=0x...,0x...` (empty = check all)
- `KEEPER_ORACLE_BLACKLIST=0x...,0x...`
- `KEEPER_SETTLEMENT_ENABLED=true`
- `KEEPER_STALE_INDEX_ENABLED=true`
- `KEEPER_LOW_BALANCE_ETH_<NETWORK>` (e.g. `KEEPER_LOW_BALANCE_ETH_MAINNET=0.1`; unset = `KEEPER_LOW_BALANCE_ETH`)
- `KEEPER_RATE_UPDOWN_ENABLED=true` (RateUpDown upkeep; true/1/on/yes or false/0/off/no, any case; any other value turns it OFF and posts an error)
- `KEEPER_RATE_UPDOWN_CHAINS=mainnet` (networks the RateUpDown upkeep runs on; unset = `KEEPER_CHAINS`)
- `KEEPER_RATE_UPDOWN_MARKETS=mainnet:0x...,mainnet:0x...` (empty = `RATE_UPDOWN_MARKETS` in `constants.ts`; non-empty replaces it)
- `INDEXER_URL=https://idxdev.kairosswap.com/graphql`

**Commits on branch:**
- `49f18d8` — feat(lambdas): add keep lambda and migrate to esbuild with shared utils
- `3a930b9` — chore(keeper): rename keep lambda to keeper
