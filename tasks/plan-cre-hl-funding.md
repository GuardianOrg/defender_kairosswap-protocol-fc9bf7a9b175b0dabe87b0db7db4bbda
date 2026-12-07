# Plan: Hyperliquid BTC funding reference rate via Chainlink CRE

Branch: `feat/cre-hl-funding-reference` (off `dev`). Workflow in `packages/cre/`, receiver in `packages/hardhat/contracts/`.

Topology: CRE workflow → forwarder → `CreFundingFeed` (Phase 8; was `CreHourlyRateFeed`), which serves two readers: `ChainlinkAdapter` → `UpgradableRateOracle(requireNonNegative=false)` → SwapCore market reference slot, `RateConvention.SpotRate` (funding is a non-compounding sum of hourly rates); and FundingRateOrderBook (`feat/rate-order-book`) through the running total by hour.

## Phase 1 — tooling
- [x] Install `chainlink-cre-skill` into the project (not global) — copied from reviewed commit `f084da5` (v0.0.24), `allowed-tools` stripped, excluded via `.git/info/exclude`
- [x] Install CRE CLI, `cre version` — v1.35.0, codesigned by Smartcontract, Inc (U52857STQU)
- [x] `cre login` (user completes browser step), `cre whoami`
- [x] Bun at the skill's minimum version (≥1.2.21) — 1.4.2 from homebrew-core, `brew pin`ned
- [x] Early Access — granted; private registry and Ethereum Sepolia enabled for the org

## Phase 2 — workflow (single source; quorum later)
- [x] Scaffold with `cre init` (TypeScript) — `packages/cre/`, deps pinned exact, `bun.lock` committed
- [x] Hourly cron after settlement (`0 2 * * * *`); fetch `fundingHistory` for BTC, last settled hour
- [x] Hour key = `floor(time / 3_600_000)` (settlement `time` has ms jitter)
- [x] Parse `fundingRate` string → fixed-point (no floats); annualize ×8760 → WAD
- [x] Encode report `(uint256 hour, int256 annualRateWad, uint256 settledAt)`; DON consensus = identical
- [x] `cre workflow simulate hl-funding --target local-simulation` passes with the log line visible

## Phase 3 — receiver contract
- [x] `contracts/dev/oracles/cre/CreHourlyRateFeed.sol` (dev/, out of audit scope)
- [x] Forwarder + pinned workflow ID, timelocked changes (zero ID = unpinned: for `MockKeystoneForwarder`, which sends no metadata, or until the deployed workflow's ID is pinned)
- [x] Strictly increasing hour, `hour == settledAt / 1h`, no future settlement; |rate| ≤ `maxAbsRateWad` reverts, not clamps
- [x] `AggregatorV3Interface` for `ChainlinkAdapter`; `updatedAt` = source settlement time
- [x] Foundry tests (25) incl. read path through `ChainlinkAdapter` → `UpgradableRateOracle(false)`

## Phase 4 — Kairos integration (local chain)
- [x] Confirm `UpgradableRateOracle` is permitted in a SpotRate market's reference slot — `createMarkets.ts` guard only rejects wrappers for `rateConvention === 0`. Caveat: wrapper emergency cutoff → `isValid=false` → E606 on spot index updates too
- [x] End-to-end SpotRate market test (`CreHourlyRateFeedMarket.t.sol`, local chain — no Base state needed); `minRateWad = -maxAbsRateWad`, `maxAge = 3h`
- [x] Found: RateIndexLib applies the rate read at update time to the whole elapsed interval, so permissionless update timing chose each inter-report slice's rate
- [x] Fix: checkpoint the index in `onReport` before storing (one-shot `setCheckpointTarget`); fixed lag, timing-independent
- [x] Outage recovery (PR review): past `maxAge` the checkpoint hit E606 and the next update applied the new rate to the whole gap, so an update made before the feed went stale changed accrual. The feed now reports its stored round as current during its own checkpoint, closing the gap at the last rate
- [x] Gas guard: `KeystoneForwarder.report()` is permissionless (v1.5.0 source), so a starved checkpoint reverts (`MIN_CHECKPOINT_GAS`) instead of being skipped; genuine failures skip with `CheckpointFailed`; workflow `gasLimit` → 3,000,000
- [x] Deploy tasks (`tasks/deployCreHourlyRateFeed.ts`): `deploy-cre-hourly-feed` → first report → `deploy-cre-feed-adapter` → existing `deploy-upgradable-wrapper --kind rate` → market → `set-cre-checkpoint-target` (verifies market → wrapper → adapter → feed, SpotRate; prints calldata when the owner is a multisig). Smoke-run end to end on the in-process network
- [ ] Market row: needs an HL-funding fixed-rate (base) oracle — none exists; mock only for testnet

## Phase 5 — real-forwarder check
- [x] Ran on a local Anvil fork of Ethereum Sepolia (no testnet funds, no deployer password): `cre workflow simulate --target local-fork --broadcast` wrote hour 497324 through Sepolia's `MockKeystoneForwarder` (tx status ✔, gas 114,714, `RateReported`); rerun skipped the already-reported hour
- [x] Fix found: the dedupe read at the finalized block misses a receiver deployed within the finality window → read at latest (the receiver enforces monotonic hours itself)

## Phase 6 — live DON (Ethereum Sepolia)
- [x] `CreHourlyRateFeed_hl_btc` at `0x037c26656c63008EfdF18712E284BeD95fd31014`: real `KeystoneForwarder` `0xF834…4482`, change delay 0, owner `0xFb68…3788`; verified on Etherscan
- [x] `hl-funding-staging` deployed to the private registry (active on deploy), workflow ID `0x000ab894…ee4d`
- [x] Workflow ID queued and activated on the feed
- [x] First DON run 2026-10-02 17:02 UTC: hour 497489 written through `KeystoneForwarder` (148,979 gas)
- [x] Redeployed after the outage-recovery fix: `CreHourlyRateFeed_hl_btc_v2` at `0xd08EEb32Cb69674134045d0c8e8a7213190D9159` (verified), workflow updated in place to ID `0x00af9af2…e5a0`, pinned before its first report. `CreHourlyRateFeed_hl_btc` (`0x037c…1014`) is retired: pre-fix bytecode, never wire it to a market
- [x] `check-cre-deployments` (CI): a committed workflow config's receiver must match the current contract source

## Phase 7 — base rate and premium (`packages/cre/hl-pricing`)
Model: `research/hyperliquid_funding/` on `feat/research-hyperliquid-funding` (pipeline note = spec, `quote_today.py` = answer key). Premium = one constant [buy_fixed, buy_floating] pair per tenor from `premium_pairs.json`, level a config setting (default p95).
- [x] Step 1: `pricing.ts` center arithmetic in bigint WAD; golden test reproduces the 2026-10-01 17:00 snapshot (30d 8.325186, 60d 7.880351, 90d 7.435516) to ~1e-14 pp; fallback and input-rule tests
- [x] Step 2: fetch-only workflow `hl-pricing-staging` (hourly at :05, no chain writes), per-source status counted across nodes. Findings on the DON:
  - Binance futures and funding: HTTP 451 on every node (location block); Binance spot via `data-api.binance.vision` works but is useless alone
  - Deribit stands in as the basis venue (model check: premiums were fitted around Binance): futures `ok ×10`, funding `ok ×10` once read in 14-day windows — a ~107 KB response failed with "response buffer too small" although the documented and simulated limit is 250 KB (44-60 KB pass)
  - 14 of 15 HTTP calls per run, so one basis venue per run (`basisVenues` config)
  - Boros currently gated out: no HL BTC dollar market traded in 24h
  - 2026-10-02 23:00 UTC: 30d 10.6395 / 60d 10.3809 / 90d 10.1223 (Deribit basis + spread, midpoint)
- [x] Step 3: `CreTenorPricingFeed` (dev/, on `CreReceiverAuth` — forwarder + pinned workflow ID, timelocked) serves `ITenorRateOracle` (centers) and `IDualSidedPremiumOracle` (up/lo, non-negative) per configured tenor: linear between tenors, flat below the first, invalid beyond the last or after `maxAge`; bounds revert at intake. 12 unit tests + a 30d SpotRate market priced entirely by CRE feeds (both sides enter at the 30d center with their own premium; stale pricing blocks entry with E611). Not deployed: reviewed first, per the drift-check process
  - `CreHourlyRateFeed` keeps its inline auth; move it onto `CreReceiverAuth` at its next redeploy (changing it now would trip the drift check on the live staging feed)
- [ ] Step 4: full workflow (median consensus per number, identical source tags, report), Sepolia deploy, wrappers
  - Model review (2026-10-07): Deribit funding overstated the spread by ~2 pp (no fixed interest term; 90d read 10.0 vs 7.7 expected). The spread now reads Binance's monthly funding archive (`data.binance.vision`, reachable where the API is 451) and its window ends at the latest Binance print, as agreed with the model owner; Deribit stays for basis only. Simulated: 8.30 / 7.97 / 7.65
  - 2026-10-07: `hl-pricing-staging` updated in place to workflow ID `0x00baa643…65ca` and pinned on `CreTenorPricingFeed_hl_btc` (`0x18a1…d242`, change delay 0)

## Phase 8 — one feed for SwapCore and the funding order book (2026-10-15)
Agreed in chat 2026-10-14/15 with nothing live: replace `CreHourlyRateFeed` with `CreFundingFeed`, which also keeps the running total of hourly rates that FundingRateOrderBook's `IFundingIndexSource` reads.
- [x] `CreFundingFeed` (dev/, on `CreReceiverAuth`): stores `cumulative` + `settledAt` per hour in one slot; reports are batches of consecutive hours (`firstHour == latestHour + 1`, at most 24), append-only; hourly WAD rates bounded by `maxAbsHourlyRateWad`; an unsettled hour (`settledAt` 0) must be rate 0 and cannot end a report. Serves `latestRoundData`/`getRoundData` (the hour's rate × 8760) and `cumulativeFundingAt`/`latestFundingHour`
- [x] Checkpoint kept: hours are written, the market index is checkpointed while `latestHour` still names the previous hour, then the report is published. A catch-up report's earlier hours only add to the total; SwapCore next reads the last hour (no old hour shown as current). Gas guard and outage recovery unchanged
- [x] Workflow changeover: activating a new ID keeps the replaced one accepted (`previousWorkflowId`) until `retirePreviousWorkflowId()` (immediate), so a new version runs alongside with no unreported hour; only the ID an activation replaced is kept. Needed `virtual` on `CreReceiverAuth._authenticate`/`activateWorkflowIdChange`; `CreTenorPricingFeed` bytecode verified identical without metadata (the drift check strips it), so its staging deployment stays valid
- [x] Workflow: reads `latestFundingHour()`, fetches `fundingHistory` from the next hour, identical consensus on the whole settled history (settlements under 20 s old wait a run), reports every settled hour since; first report backfills 24 h; a hole becomes an unsettled zero hour only once a later hour settled and it is 6 h old (`skipAfterHours`), otherwise the report stops before it. Cron `30 0-10,15,20,30,45 * * * *` (an up-to-date feed skips the fetch; the late slots catch settlements stamped after :10), `gasLimit` 4M (24-hour catch-up with the real checkpoint: ~790k gas under `--isolate`, passes inside a 3.7M cap)
- [x] Tests: 30 feed unit (incl. split-invariance fuzz, unsettled hours, changeover, checkpoint ordering, gas guard) + 7 SwapCore market (catch-up accrual, 24-hour gas) + pricing-feed market moved to the new feed; 16 workflow unit; `local-simulation` against live Hyperliquid (24-hour bootstrap, 0 unsettled)
- [x] Tooling: `deploy-cre-funding-feed` (`--max-abs-hourly-rate`, default 0.04); adapter / checkpoint tasks read `CreFundingFeed`; staging `receiver` emptied until the new feed is deployed (the deployed `hl-funding-staging` still runs the previous version against `CreHourlyRateFeed_hl_btc_v2`; both are superseded)
- [x] `CreFundingFeed_hl_btc` on Sepolia at `0x80f87C61d7b9C0735524CD4Dbf93CB52497e4351` (deployer `0xa1a5…93EC`, the CRE key as before; owner `0xFb68…3788`; real `KeystoneForwarder`; unpinned, change delay 0). Staging `receiver` set; `staging-settings` simulation builds the 24-hour first report (hours 497773–497796, none unsettled); `check-cre-deployments` passes for both staging receivers
- [x] 2026-10-15: `hl-funding-staging` redeployed in place (`cre workflow deploy`; CLI 1.35 has no `update`) as workflow ID `0x008733da17359ca5cdba11cd25298d3b299d3636fed905bf1976f8e0b958c9fb`; its first run wrote the 24-hour backfill (hours 497773–497796). Feed verified on Etherscan (`hardhat verify`; hardhat-deploy's `etherscan-verify` still calls the retired V1 API) and pinned (queue `0x320b514e…`, activate `0xe9372e56…`)
- [ ] After `feat/rate-order-book` merges: declare `CreFundingFeed is IFundingIndexSource` and add an order book ↔ feed end-to-end test (the interface lives on that branch; the feed's selectors are checked against it here)

## Phase 9 — hardening and pin-at-deploy redeploys (2026-10-26)
- [x] Full report of only unsettled hours carries a 24h+ settlement gap (the trailing-zero trim had stalled the feed for good); cron every minute :00–:10, skipping once the hour is reported
- [x] Review fixes: unsettled hours ≥ `MIN_UNSETTLED_AGE_HOURS` (6) old and an unsettled-only report must continue the history (else future hours could be zeroed for good); `CreReceiverAuth` gains an immediate `pause`, refuses re-unpinning (zero ID), and expires matured changes after `ACTIVATION_WINDOW` (14 d)
- [x] Sepolia, both pinned at deploy from the CRE key (owner `0xFb68…3788`, change delay 0): `CreFundingFeed_hl_btc_v3` `0xbE58…E7d8` ← `hl-funding-staging` `0x0025497b…8956`; `CreTenorPricingFeed_hl_btc_v2` `0xA6c0…5208` ← `hl-pricing-staging` `0x00365585…e326`
- [x] Glamsterdam on Sepolia (EIP-8037, ~98k gas per new slot): a fresh pricing feed's first report needs ~650k, over hl-pricing's 500k limit; limits now 1.5M (pricing) and 8M (funding, staging and production). Both workflows fail a run when the receiver reverts (`receiverContractExecutionStatus`), since the forwarder's tx succeeds either way. Repinned in place: funding `0x0066c88f…70a9` (previous `0x0025497b…` until retired), pricing `0x00b9e8fd…ed08`
- [x] Live on Sepolia 2026-10-26 18:00: funding hour 18:00 from `0x0066c88f…` (319k gas), pricing's first quote from `0x00b9e8fd…` (649,633 gas, as estimated)
- [x] HL BTC `fundingHistory`, Oct 2024–Oct 2026: 17,520 settlements, one per hour, no duplicates, no missing hours, none before the hour mark; median 41 ms after it, latest 14m47s (2025-07-19 10:14:47, after the :00–:10 cron window). Kept the fail-closed throw on two settlements in one hour (summing would silently drop a settlement arriving after its hour is reported, e.g. an interval change) and added cron slots at :15/:20/:30/:45
- [ ] Checkpoint budget under Glamsterdam: Sepolia's markets all use a mock Cumulative oracle, where `updateMarketRateIndex` estimates ~231k execution, well inside the 1M non-poke share of `CHECKPOINT_CALL_GAS`. Pokes are capped per oracle (500k) and fail alone, silently. Measure the real CRE SpotRate stack (create-cre-legacy-market) before any `set-cre-checkpoint-target`; mainnet SwapCore's fixed budgets (`POKE_GAS_LIMIT`, `ADJUDICATION_CALL_GAS`, EIP-7825 gates) need the same re-measurement before Glamsterdam reaches Ethereum mainnet
- [ ] Base: owner multisig `0x3Ad86338cD0C36b3064f6250EAF21D91fcbdC45C`, default 2-day change delay, deployer the CRE key (funded); config `ethereum-mainnet-base-1`

## Later
- Quorum across Dwellir / Chainstack / HL public API
- Base-rate and risk-premium workflows (new receivers; existing oracles only take EIP-712 signer posts); private registry allows 3 workflows per org
- Before production: `deploy-cre-funding-feed` refuses an unpinned feed on base/mainnet, but the workflow ID depends on the feed address in its config. Order: set `receiver` to the deployer's next CREATE address, compute the ID with `cre workflow hash hl-funding --target <target>` (same algorithm as the on-chain ID), deploy the feed pinned to it, then `cre workflow deploy`
- ~~Before production: each workflow update changes the ID, and a ≥1-day ID timelock drops reports for that long~~ — resolved for `CreFundingFeed` in Phase 8 (run alongside; the replaced ID stays accepted until retired). `CreTenorPricingFeed` still has single-ID auth: add the same override at its next redeploy
- Before production: **revisit the hl-pricing daily tail.** The monthly archive leaves the spread up to a month stale (90d 7.72 vs 7.96 six days into October). Rebuilding the current month from the daily 1-minute premium index closes it to ~1 day, but needs on-chain memory to fit the 15-call budget — see `packages/cre/hl-pricing/README.md` § Before production
