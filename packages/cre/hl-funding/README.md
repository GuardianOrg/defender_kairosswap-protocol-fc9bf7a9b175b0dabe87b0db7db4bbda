# hl-funding

CRE workflow that publishes Hyperliquid's settled hourly funding for one coin (`coin` in the target's
config: BTC or ETH) to that coin's own `CreFundingFeed`
(`packages/hardhat/contracts/dev/oracles/cre/CreFundingFeed.sol`). The feed keeps the running total of
the hourly rates and serves it two ways: the latest hour annualized (`AggregatorV3Interface`) for a
SwapCore `SpotRate` reference market, and the running total by hour for FundingRateOrderBook.

Each run (cron at :30 seconds past every minute from :00 to :10, then :15, :20, :30 and :45, so a failed
run is retried a minute later, a settlement Hyperliquid stamps late still lands within its hour, and the
order book's wait for the new hour stays short) reads the feed's latest hour, and once the current hour
is reported skips the rest; otherwise it fetches `fundingHistory` from the next hour on, and reports
every settled hour since then in one report:
`(uint256 firstHour, int256[] hourlyRatesWad, uint256[] settledAts)`.

- An hour is `floor(settlementTimeMs / 3_600_000)` (settlement times carry millisecond jitter); a rate is
  the hour's funding as a WAD fraction (0.00125% → `1.25e13`), parsed as an exact decimal
- Hours are consecutive: the feed rejects a report that does not start at its latest hour + 1, so a
  missed run is caught up by the next one (up to 24 hours per report)
- A feed's first report backfills `lookbackHours` (24), the most one report holds. The order book's band
  reads the hour 24 hours back, one before the first reported, so series can open from the next hour on
- Nodes agree on the whole settled history with identical consensus; settlements younger than 20 seconds
  wait for the next run so nodes querying a few seconds apart see the same history
- An hour Hyperliquid never settled (e.g. a chain halt) is reported as unsettled (rate 0, `settledAt` 0)
  only once a later hour has settled and it is `skipAfterHours` (6) old. Until then the report stops
  before it, so a slow API never loses an hour. Without this, the consecutive-hours rule would stall the
  feed for good. A gap of 24 hours or more fills whole reports of unsettled hours, which the feed accepts
  as the one case where a report may end on an unsettled hour
- Runs whose |hourly rate| exceeds `maxAbsHourlyRate` fail closed; the feed enforces the same bound
- Two settlements in one hour stop every run (`two <coin> settlements in hour …`) until a fix ships. It never
  happened for BTC from Oct 2024 to Oct 2026 (17,520 hours, one settlement each, latest 14m47s after the
  mark) or for ETH from Oct 2024 to Nov 2026 (18,358 hours, no gaps, also 14m47s; largest |hourly rate|
  0.0386%). If it does: check whether Hyperliquid replayed a halt, changed its funding interval, or issued a
  correction; each needs different handling. The feed's staleness alarm is the trigger: nothing is
  written meanwhile, the order book stops trading at the next hour, and SwapCore's adapter goes stale
  after its `maxAge` (3h)

The feed checkpoints the SwapCore market's rate index before publishing each report, so each hour
accrues from its report's arrival to the next regardless of third-party index updates; a catch-up
report's earlier hours only add to the running total. The checkpoint runs with a guaranteed 2.5M gas
budget and reverts below it, so the feed needs `MIN_CHECKPOINT_GAS` (about 2.64M) left when the
checkpoint starts. `gasLimit` is `8000000`: on Sepolia (Glamsterdam, EIP-8037: a new storage slot costs
about 98k gas) a 24-hour catch-up measured 3.02M without a checkpoint and a one-hour report about 319k.
Foundry runs on Osaka pricing and understates new-storage costs, so size gas from Sepolia receipts.

## Targets

| Target | Config | Purpose |
|---|---|---|
| `local-simulation` | `config.local-simulation.json` | Dry run against live data; no report, no chain |
| `local-fork` | `config.local-fork.json` (gitignored, per run) | Anvil fork of Sepolia; `--broadcast` goes through Sepolia's `MockKeystoneForwarder` |
| `staging-settings` | `config.staging.json` | Ethereum Sepolia; deployed as `hl-funding-staging` (workflow ID `0x00bdf4c6…ad35`) → `CreFundingFeed_hl_btc_v3` (`0xbE5872d21363Ef1e9a17f7Dc18f0705A35D2E7d8`), pinned at deploy |
| `production-settings` | `config.production.json` | Base mainnet; deployed as `hl-funding-production` (private registry, workflow ID `0x00a003ea…e082`) → `CreFundingFeed_hl_btc` (`0x037c26656c63008EfdF18712E284BeD95fd31014`), owned by the Safe `0x3Ad86338cD0C36b3064f6250EAF21D91fcbdC45C` |
| `eth-local-simulation` | `config.eth.local-simulation.json` | ETH dry run against live data; no report, no chain |
| `eth-staging-settings` | `config.eth.staging.json` | ETH on Ethereum Sepolia → `CreFundingFeed_hl_eth` (`0xd92570d029319932E656ddCFF82d048Bd3fDeE86`). Not running: `hl-funding-eth-staging` was deleted on 2026-11-05 to free a slot for production, so the feed is stale |
| `eth-production-settings` | `config.eth.production.json` | ETH on Base mainnet; deployed as `hl-funding-eth-production` (private registry, workflow ID `0x007519d8…0853`) → `CreFundingFeed_hl_eth` (`0xd08EEb32Cb69674134045d0c8e8a7213190D9159`), owned by the Safe `0x3Ad86338cD0C36b3064f6250EAF21D91fcbdC45C` |

Each coin shares this code but has its own config, workflow name, workflow ID and feed. A change to
`main.ts` or `funding.ts` moves every coin's workflow ID, so each feed needs its own re-pin (see "Changing
the workflow").

### Local fork run

```bash
anvil --fork-url https://ethereum-sepolia-rpc.publicnode.com          # keeps chainId 11155111
cd packages/hardhat && npx hardhat deploy-cre-funding-feed --network sepoliaFork --name hl_btc \
  --forwarder 0x15fC6ae953E024d975e77382eEeC56A9101f9F88 --description "HL BTC funding" --unpinned --change-delay-sec 0
cast rpc anvil_setBalance <CRE key address> 0x8AC7230489E80000   # fake ETH for the broadcast key
# copy config.staging.json to config.local-fork.json and set "receiver" to the feed address, then:
cre workflow simulate hl-funding --target local-fork --non-interactive --trigger-index 0 --broadcast
```

`0x15fC…9F88` is Sepolia's `MockKeystoneForwarder` per the CRE forwarder directory.

### Deployed workflow (Ethereum Sepolia)

A workflow's ID hashes its config, which names the receiver, so the feed is pinned at deploy to the ID
of a config that names the feed's predicted address (base and mainnet refuse an unpinned feed):

1. Set `receiver` in the target's config to the deployer's next CREATE address
   (`getCreateAddress({ from: deployer, nonce })`; the deployer must send nothing else before step 3).
2. `cre workflow hash hl-funding --target <target>`: the workflow ID. Change nothing in `hl-funding/`
   and do not update the CLI until step 4, or the ID moves.
3. From `packages/hardhat`, deploy the feed pinned to that ID and check it lands at the predicted address:
   `npx hardhat compile`, then `deploy-cre-funding-feed --network <network> --name <name> --forwarder
   <KeystoneForwarder> --description "…" --workflow-id <ID> --change-delay-sec <delay> --owner <owner>`
   (the owner must not be the deploying key). Staging deploys from the CRE key with no password:
   ```bash
   ( set -a; . ../cre/.env; set +a
     k="$CRE_ETH_PRIVATE_KEY"; [ "${k#0x}" = "$k" ] && k="0x$k"
     __RUNTIME_DEPLOYER_PRIVATE_KEY="$k" npx hardhat deploy-cre-funding-feed --network sepolia … )
   ```
   `pnpm run deploy deploy-cre-funding-feed …` uses the encrypted deployer key instead. Take the
   forwarder from `cre workflow supported-chains`; on Sepolia it is `0xF8344CFd5c43616a4366C34E3EEE75af79a74482`.
   Verify it so the owner can use Etherscan's Write Contract tab: `npx hardhat verify --network sepolia
   --contract contracts/dev/oracles/cre/CreFundingFeed.sol:CreFundingFeed <address> <constructor args>`
   (hardhat-deploy's `etherscan-verify` calls Etherscan's retired V1 API).
4. `cre workflow deploy hl-funding --target <target>` (private registry: active on deploy, no wallet or
   gas needed) and check it prints the same ID.

If the feed lands elsewhere, recompute the ID for its real address and have the owner
`queueWorkflowIdChange` / `activateWorkflowIdChange` to it before the workflow's reports are accepted.

To change a deployed version in place, run the same `cre workflow deploy` again (the CLI has no
`update`); it replaces the running version and prints its new ID. `cre workflow hash hl-funding
--target <target>` computes that ID beforehand.

Monitor with `cre workflow get hl-funding --target staging-settings` and the feed's `HourReported` events.

### Changing the workflow

Every update gets a new workflow ID, and a pinned feed accepts a new ID only after its timelock. To
change versions with no unreported hour, run the new version alongside the old one:

1. Deploy the new version under a new workflow name; its reports revert until its ID is active.
2. `queueWorkflowIdChange(<new ID>)`, wait out the timelock, `activateWorkflowIdChange()` within the
   following 14 days (`ACTIVATION_WINDOW`; a stale change must be queued again). The feed keeps
   accepting the old ID too (`previousWorkflowId`), so both report and whichever lands an hour first
   wins; the other's duplicate reverts.
3. Once the new version is trusted, `retirePreviousWorkflowId()` (immediate) and delete the old workflow.
   If the old version is being replaced because it is wrong, retire it in the same step as activating.

The private registry allows three workflows per org, so step 1 needs a free slot.

To stop a misbehaving workflow at once, the owner calls `pause()`: the feed rejects every report until
`unpause()`, with no timelock since it only narrows who may report. Pausing the workflow in CRE stops it
too, but that is the CRE account's call, not the feed owner's. A pinned feed can never be unpinned:
`queueWorkflowIdChange` refuses the zero ID.

## Run

From `packages/cre/`:

```bash
bun install --cwd hl-funding --frozen-lockfile
bunx --cwd hl-funding cre-setup
cre workflow simulate hl-funding --target local-simulation --non-interactive --trigger-index 0
cre workflow simulate hl-funding --target eth-local-simulation --non-interactive --trigger-index 0
```

`samplePreviousHour` in the simulation config stands in for the feed's latest hour (`0` simulates a
first report). Unit tests: `bun test --cwd hl-funding`.

## To verify before any live use

- `maxAbsHourlyRate` (`0.04`) assumes Hyperliquid's 4%/hour funding cap
- `skipAfterHours` (`6`) is how long an unsettled hour stalls the feed (and the order book) before it is
  reported as zero
