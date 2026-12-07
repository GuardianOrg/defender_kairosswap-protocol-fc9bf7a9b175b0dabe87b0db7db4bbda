# Victory Risk Premium Oracle

Python Lambda that prices V1 fixed-rate swap **risk premiums** off live Aave V3 USDC state and posts them to `RiskRateOracle.postRiskPremiums()` on a 15-minute schedule — posting only when premiums move materially or a heartbeat is due (see [Posting Cadence](#posting-cadence)). Source chain (Aave read) and destination chain (oracle post) are configured independently via env vars — see below.

`baseRate` is **not** posted by this Lambda — it is derived on-chain from live IRM state per interaction. The contract / frontend composes:

```
fixed_offer = baseRate + up_premium_apy
fixed_bid   = baseRate − lo_premium_apy
```

## Pipeline

1. **Read live IRM** — `Pool.getReserveData(USDC)` → IRM strategy → `(u_kink, slope1, slope2)`. Tries V3.0 immutable getters; falls back to V3.1 `getInterestRateData(reserve)`.
2. **Sample 12h utilization** — `PoolDataProvider.getReserveData` at hourly block offsets, averaged.
3. **Compute premiums** — bucket the inception by normalized distance-to-kink; look up pre-calibrated quantiles in `models/premium_table_aave_mainnet_usdc.json`; scale by live channel slopes; convert APR → APY. Tenors: **1/30/60/90 calibrated**, **180/365 prior-priced** (90d-anchored, markup default 0 — see [μ Table](#-table)).
4. **Pre-check & post** — read current on-chain values; skip unless a premium moved ≥ `POST_INCREASE_THRESHOLD_BPS` or the heartbeat is due (see [Posting Cadence](#posting-cadence)). When posting: EIP-712 N-of-M signed tx (1-of-1 day-1) via KMS-backed signer.

## Run Locally

```bash
# 1. Install dependencies
pip install -r requirements.txt

# 2. Copy and fill in .env.local (secrets / KMS key only — oracles are not env)
cp .env.example .env.local

# 3. Replay one chain of the checked-in schedule file (dry run — no on-chain tx)
python run_local.py --event deploy/schedules.prod.json --chain base --dry-run

# 4. Or one oracle by hand
python run_local.py --network mainnet --model-key aaveUsdcBorrow \
    --oracle 0x9D2AB2720A374399AE922AFfBc075f6d0ceAB945 --tenors 1,30,60,90,180,365 --dry-run
```

Requires AWS credentials (profile `kairos`) for Secrets Manager + KMS access.

## Deploy

```bash
KMS_ORACLE_SIGNER_KEY_ID=… bash deploy/deploy.sh dev          # build + push + deploy dev
KMS_ORACLE_SIGNER_KEY_ID=… PROMOTE_FROM=dev bash deploy/deploy.sh prod   # re-tag dev's digest
DEPLOY_PLAN=1 KMS_ORACLE_SIGNER_KEY_ID=… bash deploy/deploy.sh dev       # show what would change, touch nothing
```

This will:
1. Validate `deploy/schedules.<env>.json` through the handler's own entry resolution
2. Check every enabled oracle on-chain: `minUpdateIntervalSec` ≤ period − 5 min, and that the KMS signer is in its signer set
3. Build a Docker image (`linux/amd64`), push to ECR (immutable `<env>-<sha>` tag), create/update the Lambda
4. Create/update **one EventBridge schedule per chain** (group `kairos-victory-<env>`) with that chain's oracles as the payload, and prune schedules for chains no longer in the file
5. Create per-oracle liveness alarms (and prune stale ones), plus function, scheduler and async-drop alarms

## The schedule file — what runs, where, how often

Which oracles run is DATA in `deploy/schedules.<env>.json`, never code or env vars:

```jsonc
{ "defaults": {"schedule": "rate(15 minutes)"},
  "chains": {
    "mainnet": { "oracles": [
      { "enabled": true,
        "riskPremiumContract": "0x9D2AB2720A374399AE922AFfBc075f6d0ceAB945",
        "modelKey": "aaveUsdcBorrow",                    // models/registry.py
        "tenors": [1, 30, 60, 90, 180, 365],             // must equal the oracle's tenorBuckets, in order
        "acknowledgedIrm": {"u_kink": 0.92, "slope1": 0.041, "slope2": 0.10, "base_rate": 0} },
      { "enabled": true, "riskPremiumContract": "0x4789…", "modelKey": "aaveUsdcBorrow1d", "tenors": [1] } ] },
    "base": { "oracles": [ … ] }
  } }
```

Each chain becomes one schedule whose payload is `{"network": "<chain>", "oracles": [<enabled entries>]}`. The handler runs the entries **in order inside one invocation**, so every send from the single signer on that chain is serialized by construction; chains run in parallel. `enabled: false` keeps an oracle on file without running it (disabled entries may have an empty address or a model that has no adapter yet). Keys starting with `_` are comments. Put the most important oracle first.

Validate without deploying: `python3 -m schedules validate deploy/schedules.prod.json --timeout 600`. Dry-run a chain locally: `python run_local.py --event deploy/schedules.prod.json --chain base --dry-run`. Full readiness check: `python scripts/preflight.py --event deploy/schedules.prod.json --live`.

### Per-oracle knobs

Optional fields on an entry. Precedence, field by field: **entry → model default (registry) → deployment env global → code default**. A malformed value fails that entry at build (paged, the other entries still run) — entries are reviewed config, not a console typo to paper over.

| Field | Shape | Notes |
|-------|-------|-------|
| `posting` | `{"increase_bps", "decrease_bps", "heartbeat_hours"}` (any subset) | Drift bars / heartbeat. Globals: `POST_INCREASE_THRESHOLD_BPS`=5, `POST_DECREASE_THRESHOLD_BPS`=15, `HEARTBEAT_HOURS`=2; the 1d model defaults to 2/2/2h. |
| `acknowledgedIrm` | `{"u_kink", "slope1", "slope2", "base_rate"}` (all four) | Arms the IRM-change alert for this oracle and seeds its first comparison; absent → disarmed. Paging is the acknowledgement: the paged values become the baseline (kept in S3), so this block never needs bumping. |
| `signal` | `{"anchor", "k_rev", "k_mom", "floor_min", "strike_error_tolerance"}` (any subset) | Signal-engine tuning over the committed artifact. The momentum reference's windows (72h median, 24h calm level) are code constants, and the market's scheduled flow (the slot cut out of the calm level, the guards' window and allowance — `routine` on the model in `models/registry.py`, none for USDT) is the model's, not a knob. Rejected on a non-signal model. |
| `baseRateOracle` | address | baseRate(T) read source: optional exact-CC composition for Aave; load-bearing for Morpho, for an enabled settlement gate, and **required by the signal engine**, which prices the strike error of the ring behind it (`data/strike_error.py`, `review/ENGINE_SIGNAL.md`) — the market's `UpgradableTenorRateOracle` wrapper. |
| `strikeErrorOracles` | `{tenorDays: address}` | Aave utilization engine only. Each tenor's base-rate wrapper (the market row's `baseSwapRateOracle`). The ring behind it interpolates its far boundary between stored samples, so after a spike inside that bracket (the nightly supply pull on mainnet USDC) its reading sits off the clean trailing rate for hours — up to 40 bp on the 12h ring. The premium **cancels** that gap: the quote is centered on the clean rate over the strike window (measured from Aave's own indices, as the window shift is), and the ring's own `realizedTwar()` at the anchor block is subtracted through the `ring` center shift, `d = rate(strike window) − ring reading`, posted as `up + d`, `lo − d` next to the `window` shift (`models/risk_premium.py` `_compose_posted`; `adapters/aave/adapter.py` `_ring_shifts`). Ring plus premium then lands on the center plus the width whatever the ring's lag at the post; on a quiet day `d` is zero. A mapped window's utilization comes from the same clean rate (the index reconstruction), not the ring's quote, so the width is keyed off the state the center describes; the ring's quote still serves the exact-CC composition. This replaced the one-sided strike error charge the engine carried from the audit finding (`lo += (e_max − tol)+`, `up += (−e_min − tol)+`, which guarded the gap as a width on one side and left the all-in rate moving with the ring); the 1d signal engine and the Morpho engine keep their charge. Per tenor because one RiskRateOracle serves markets on different rings (mainnet 30d on the 12h ring, 60d/90d on the 24h ring); tenors sharing a wrapper share one read (four calls: `downstream`, `baseRateRing`, `twarWindowSec`, `realizedTwar`); 180d/365d follow their 90d anchor and cannot be declared. The same wrappers also serve each tenor's **baseRate(T)** when the entry names no single `baseRateOracle` (it cannot, with `baseWindowHours`): one `getRates` per distinct wrapper, so composition is exact-CC per tenor; that read is fail-open like `baseRateOracle`'s, and a tenor with no wrapper (the 1d bucket) composes on the standalone path. The ring read is part of the quote: an unreadable or invalid ring, or a ring whose window disagrees with the tenor's `baseWindowHours`, skips the tick and leaves the last post standing (the oracle's `maxAgeSec` and the heartbeat bound how long a stale post lives). Absent → nothing shifted, nothing read. The archive keeps each ring's reading (`ring_readings`) and, per quote, `ring_shift_cc`, `ring_twar_cc` and `strike_window_cc`. `tests/test_base_window_compat.py` fails the run when a mainnet market row's wrapper and the map disagree, or a live market is unmapped. |
| `centerWindowHours` | `{tenorDays: hours}` | Aave utilization engine only. Tenors whose quote is CENTERED on the rate over another window than the one their market strikes on (allowed: 12, 24; must differ from the tenor's `baseWindowHours`). The premium carries the difference as a center shift: `d = rate(center window) − rate(strike window)`, both measured from Aave's own indices, posted as `up + d`, `lo − d` after every width and floor, then clamped at zero (`models/risk_premium.py` `_compose_posted`). Use: the mainnet 30d market strikes on the 12h ring, so the whale's nightly supply pull moves its baseRate for half a day while the 60d/90d rings barely move; centering 30d on the 24h rate posts the pair where a 24h-struck market would sit and takes the midnight jump out of the posted quote. 180d/365d follow their 90d anchor and cannot be declared. Reads the center window's far-end index sample if no other tenor already does. The read is part of the quote: an unmeasurable window skips the tick. Absent → nothing shifted, nothing read. |
| `minWidthBps` | number | Utilization engines only (Aave `util_bucket`, Morpho). The per-side minimum width in basis points (`FLOOR_PREMIUM`, 50, when absent). A width, not a bound: the posted side can go below it through a center shift, and stops at zero. The oracle's `minRateBoundWad` must therefore be 0 (preflight and `test_contract_compat` check it; the poster lifts a side under the bound back to it, so until the bound is 0 a shifted side is priced by the parameter, not the model). Measured job (research/imbalance_center floor_edge*): posted-premium staleness ≤ 5 bp plus the settlement share of the strike's known drift, 7–15 bp at 30d → 20 bp is the intended setting once the bound is 0. |
| `baseWindowHours` | `{tenorDays: hours}` | Aave utilization engine only. Tenors whose market strikes on a baseRate ring with a window other than the 12h default (allowed: 12, 24). Those tenors are priced off the utilization implied by the rate over THAT window — one `getReserveData` at the window's far end (every window takes its own far-end sample, the 12h default included: the hourly utilization walk's oldest sample sits one hour short of the window), plus a curve-change check over it. 180d/365d follow their 90d anchor and cannot be declared. Cannot be combined with `baseRateOracle` (one address is one window). Absent → every tenor on 12h, byte-identical to before. `tests/test_base_window_compat.py` fails the run when a declaration and the market's deployed ring disagree. |
| `leverage` | number > 0 | Diagnostic only (closure reporting). |
| `settlementGate` | today's block (`enabled`, `mode`, `kairos_markets`, `group_markets`, …) | Off by default; `enabled: true` demands every id (see review/GATE.md). |
| `inventoryLean` | `{"enabled", "tenors", "kairos_markets", "mode", "slopeBpPerPct", "token_decimals"}` | Aave utilization engine only; independent of the gate. `tenors` names which of the entry's tenors are leaned (1d refused) and `kairos_markets` (`{"fixed"\|"floating": {tenorDays: id}}`) the Kairos pair for each; with a gate on the same entry the ids must agree. Per leaned tenor the pair's two pools and open books are read at the anchor (`data/kairos_pool.py` for depth, `data/kairos_book.py`: expiry queue tail → `swapPositions`, unsettled only) and netted as notional × remaining term; the state is that net over the crowded pool's capacity (seasoned collateral × leverage / baseRate, the inverse of `SwapFormulas.calculateLPCollateral`), in [−1, 1]. The lean is price impact: `slopeBpPerPct` (default 10, at most 50) bp per 1% of the crowded pool sold, so lean = slope × state × 100 bp, with no ceiling (a locked book leans slope × 100 bp) and no dependence on the widths, the gate's charge or the center shifts; posted as +lean on the crowded pool's side and −lean on the empty pool's, after every width and the gate, the empty side clamped at zero (`models/inventory_lean.py`, `adapter.apply_inventory_lean`). The spread is unchanged until the empty side reaches zero; the pair moves. The old `kink` / `fractionAtKink` / `fractionAtLock` keys are refused. `mode` defaults to `enforce`; `observe` computes and archives without applying. Each quote archives `inventory_lean` and the tick `kairos_books`; the digest prints one lean line per market. A failed pair read leans 0 for the tick and says so in meta (`skipped`); the tick still posts. See review/INVENTORY_LEAN.md. |
| `feeDiscount` | `{"enabled", "mode", "shareOfPool", "tenors"}` | Aave utilization engine only; rides on `inventoryLean` (refused without an enabled lean, sized from the lean's pair read). The contract adds a utilization fee to every swap on top of the posted premium, on both sides, paid to that market's own pool: the average of its fee curve (`utilFeeSlopeWad`, `kinkUtilization`, `maxKinkFeeWad`, read off `markets(bytes32)`) over the share of the pool the buy locks, at the pool's utilization as the contract prices it (locked over the seasoned depth capped at spot). The tables cover the rate risk alone, so the buyer's all-in is width plus fee. Per side, from its own pool, the discount is the fee a `shareOfPool` bite (the buy rate limit's share, default 0.25) would pay, capped at the fee rate at the kink, taken off the width before the lean and clamped at zero (`models/utilization_fee.py`, `adapter.apply_fee_discount`): below the kink the all-in is then width ± lean, above it the cliff stays with the contract. `mode` defaults to `observe` (computed and archived per side, nothing applied); `enforce` is refused unless the lean is enforced on the same entry. `tenors` defaults to the lean's. Each quote archives `fee_discount` (`u`, `fee`, `discount`, `applied`, `clamp` per side); the digest prints one line per market. The discount runs only where the lean runs: a tenor the lean skips this tick (pair or books not read, no base rate) keeps its un-discounted sides and says so (`skipped`). See review/FEE_DISCOUNT.md. |

### The label

Every oracle is known everywhere as **`<network>-<modelKey>`** (e.g. `mainnet-aaveUsdcBorrow`, `mainnet-aaveUsdcBorrow1d`): the Slack footer, the `MarketTick` EMF `Market` dimension and its liveness alarm `…-not-running-<label>`, the S3 archive prefix `victory_runs/<env>/<label>/`, the durable alert-dedup key, and the golden fixture name.

## How to add things

Three recipes. Each ends the same way: deploy dev, watch one tick per chain, promote prod.

```bash
python3 -m schedules validate deploy/schedules.dev.json --timeout 600   # after every edit
DEPLOY_PLAN=1 KMS_ORACLE_SIGNER_KEY_ID=… bash deploy/deploy.sh dev       # see what would change
KMS_ORACLE_SIGNER_KEY_ID=… bash deploy/deploy.sh dev                     # deploy dev
KMS_ORACLE_SIGNER_KEY_ID=… PROMOTE_FROM=dev bash deploy/deploy.sh prod   # promote the same image
```

### 1. A new market oracle (existing model)

*Example: Aave USDC borrow on Arbitrum, or a second Aave oracle on Base.*

1. **Deploy the `RiskRateOracle`** with the hardhat task `deploy-risk-rate-oracle`. Its `tenorBuckets` must be exactly the tenors you will list (in days × 86400, ascending), `minUpdateIntervalSec` must be ≤ 600 for a 15-minute schedule, and the signer set must contain the KMS address `0x75e6754903125d606A544ee30b010b60f5a0Da35`. Commit the deployment artifact (`packages/hardhat/deployments/<net>/…json`) — the tests read it.
2. **New chain only:** add the network to `config.json → networks` with `chain_id`, `alchemy`, `poa`, `confirmations`, `min_signer_balance_eth`, `min_priority_fee_gwei`, `public_rpcs`, and the reserve under `assets` (e.g. `"usdc": "0x…"`). Add the `ETH_NODE_URL_<NET>` secret and fund the signer address on that chain.
3. **Add the entry** to both `deploy/schedules.dev.json` and `deploy/schedules.prod.json`, under the chain, in priority order:
   ```json
   {"enabled": true,
    "riskPremiumContract": "0x…",
    "modelKey": "aaveUsdcBorrow",
    "tenors": [1, 30, 60, 90, 180, 365],
    "acknowledgedIrm": {"u_kink": 0.92, "slope1": 0.04, "slope2": 0.10, "base_rate": 0}}
   ```
   `acknowledgedIrm` is optional (it arms the IRM-change alert); read the live values first. Add `"posting"` only if this oracle needs different drift bars than the deployment defaults.
4. Validate, plan, deploy dev, promote. The deploy checks the oracle's cadence and signer on-chain before building, and creates the oracle's liveness alarm.

To park an oracle without running it, set `"enabled": false` (its address may even be empty). To retire one, set `enabled: false` and redeploy — its schedule entry and alarm are pruned.

### 2. A new tenor list

Tenors are a property of the **oracle contract**, not of the model: `tenorBuckets` is set at deploy and can only be changed later through the contract's 3-day timelock, which also wipes its stored rates. So a new tenor list means a new oracle, or a timelocked change to an existing one.

1. Check the model supports every tenor: `supported_tenors` in `models/registry.py` (`aaveUsdcBorrow` prices 1/30/60/90 from calibration and 180/365 as prior-priced; `aaveUsdcBorrow1d` and `aaveUsdtBorrow1d` price `[1]` only). An entry naming an unsupported tenor fails validation.
2. Deploy an oracle with those exact `tenorBuckets` (or queue `setTenorBuckets` on the existing one and wait out the timelock).
3. Put the same list, ascending, in the entry's `"tenors"`. The lambda posts the whole vector positionally; a mismatch reverts `TenorMismatch` on chain, and `tests/test_contract_compat.py` catches it before that from the deployment artifact.
4. Add the matching `UpgradableSidedPremiumOracle_…_<tenor>_{up,lo}` wrappers for each tenor a Kairos market will consume (hardhat `deployRiskPremiumWrappers`).

### 3. A new risk model

*Example: a Base-calibrated Aave table, a Compound adapter, a new engine.*

1. **Produce the artifact**: a premium table (`models/calibrate_aave.py` / `calibrate_morpho.py`) or signal params (`models/calibrate_signal.py`). Commit it under `models/`. It ships in the image; the lambda only reads it.
2. **Register the model** in `models/registry.py`:
   ```python
   Model(key="aaveUsdcBorrowBase", protocol="aave", asset="usdc", side="borrow",
         engine="util_bucket", supported_tenors=TENORS_DAYS,
         table_path=_HERE / "premium_table_aave_base_usdc.json"),
   ```
   - `key` is the `modelKey` entries will use — name it `<protocol><Asset><Side>[<variant>]`.
   - `protocol` must be in `handler.ADAPTERS` (`aave`, `morpho`, `morpho_benchmark`). A **new protocol** needs an adapter under `adapters/<protocol>/` implementing `fetch_live_state` and `compute_quotes` (see `adapters/aave/adapter.py`), registered in `handler.ADAPTERS`, and its deployment addresses in `data/`.
   - `engine` is `util_bucket`, `signal`, `morpho`, or `benchmark`; a **new engine** is a new module under `models/`, a branch in the adapter's `compute_quotes`, and a value added to `models.registry.ENGINES`. The `benchmark` engine (protocol `morpho_benchmark`, `adapters/morpho/benchmark_adapter.py`) prices a blend of Morpho markets: the model lists its `members` (asset key, own table, weight cap; the uncapped absorber first), `asset` resolves to the blend cumulative index, and the entry's `baseRateOracle` is the blend ring. Member ids and caps are re-checked against the chain every tick.
   - `side` is `borrow` or `supply`. A Morpho **supply** model (`morphoCbbtcUsdcSupply`) uses the same `morpho` engine with its own band, cut on supply-rate paths by `python -m models.calibrate_morpho --panel <panel_1h.parquet> --side supply` (schema `kairos.premium_table.morpho.supply.v2`; the borrow band cannot be rescaled into supply space, see the adapter docstring). Its entry's `baseRateOracle` is the `MorphoSupplyBaseRateV1` ring over `CumulativeIndexSupplyMorpho` (#1310: the borrow ring's blend with the target at rateAtTarget × 0.9 × (1 − fee)); the pricing state still comes from the borrow index (24h index-ratio TWAR, inverted with the runtime's `_solve_err`), never from the supply ring. No settlement gate on the supply side.
   - `asset` must have an id under `networks.<net>.assets` on every chain the model will run on.
   - Optional defaults: `posting` (drift bars/heartbeat) and `leverage`.
   The registry validates itself at import — a typo or a missing artifact fails `pytest` and the deploy's validation step, never a tick.
3. **Pin it with tests**: `tests/test_registry.py` checks every artifact loads; add a golden if the model is recordable (`python scripts/record_tick.py --network <net> --model-key <key>`, then `UPDATE_GOLDEN=1 pytest tests/test_golden.py`).
4. **Use it**: point an entry's `modelKey` at it (recipe 1). Switching a live oracle from one model to another is just that one field.

## Posting Cadence

The lambda runs every **15 minutes** but does **not** post every tick. After computing premiums it reads the current on-chain values and posts only when:

- **drift** — any tenor×side has moved from the last posted value by an *asymmetric* bar: a premium **increase** posts on ≥ `POST_INCREASE_THRESHOLD_BPS` (default 5bp), but a **decrease** posts only on ≥ `POST_DECREASE_THRESHOLD_BPS` (default 15bp), or
- **heartbeat** — it has been ≥ `HEARTBEAT_HOURS` (default 2h) since the last post (keeps the oracle fresh, well under its `maxAgeSec`, 6h on the 30/60/90 and 1d oracles).
- the targets are compared **clipped to the oracle's absolute bounds** (`minRateBoundWad` / `maxRateBoundWad`, read with the stored premiums): a side the model prices under the minimum is stored at the minimum by the poster's clamp, so the gate compares what would be stored with what is stored rather than reading that lift as a fall every tick. The absolute-bound clamp pages once per process per tenor and side; the per-post change-cap clamp pages every time.

Otherwise it early-exits with no transaction and no Slack. A tenor with no prior on-chain value, or any on-chain read failure, **fails open** → it posts rather than risk the oracle going stale.

The down bar is larger so the premium rises readily but is slow to fall: an isolated utilization dip (e.g. a brief supply withdrawal aliasing through the 12h `u_incept` window) does not on its own trigger a post. This is a **whole-vector** decision, not a per-side hold: once any tenor×side clears the increase bar — or the heartbeat is due — the entire fresh premium vector is posted, dip included. So a small decrease is **deferred, not held** (it can lag the model's lower value by up to the heartbeat interval, never longer); the asymmetric bars cut redundant reposts from a recurring utilization wobble and lean conservative on timing — they are not a per-side floor. Set `POST_DECREASE_THRESHOLD_BPS` == `POST_INCREASE_THRESHOLD_BPS` for symmetric behavior. These two bars are also the max staleness of the on-chain quote between heartbeats — it can lag the model by up to `POST_INCREASE_THRESHOLD_BPS` below (it's quick to rise) and up to `POST_DECREASE_THRESHOLD_BPS` above (it holds conservatively high) — so smaller bars track tighter at the cost of more posts. The deployment-wide defaults are env vars (runtime-tunable via `aws lambda update-function-configuration --environment`; tuned values survive deploys); an entry's `posting` block overrides them per oracle. Each chain's period must stay above its oracles' `minUpdateIntervalSec` (deploy checks this) so a triggered post is never rejected `UpdateTooFrequent`.

## Slack & Alerts

Slack is kept to scannable, human-actionable signal:

- **Post card — notable posts only** (`POST_CARD_MODE`, default `notable`). A post is the lambda doing its job, so a routine drift or heartbeat post is **silent** (it lives in the run archive). A post cards only when a human should glance at it: the market's **first post**, the poster **clamped** a value this tick, an **anomaly** fired this tick, or the post is the **recovery** after a failed tick. Dry-run (dev) ticks never card. The header carries the story — `✅ prod · mainnet-aaveUsdcBorrow · first post · util 88.1% / kink 92%` — and the table shows each tenor's level and its move (bp) since the last on-chain value (levels only on a first post). A **Dashboard** link opens `/tools/risk-premium` for that oracle on the internal app (`APP_URL`). `all` restores a card on every post (dry-run included); `off` disables the card. Alerts below are unaffected. A skipped tick is always silent.
- **⚠️ IRM changed** — a heads-up when live Aave IRM differs from the entry's `acknowledgedIrm` baseline, so you can inspect what Aave changed and why. Pricing always uses live IRM. Pages once per change and that page IS the acknowledgement: the values it showed become the baseline (`victory_runs/<env>/alert_baselines/<market>.json`), so the condition is gone from the next tick (no post card, no digest line) and a further change pages again as `previous → new`, not `schedule → new`. The entry's block only seeds the first comparison. Disarmed when the entry has no block.
- **⚠️ Outside calibrated support** — a separate alert when `x_norm` falls beyond the μ-table's populated buckets for a **calibrated** tenor (1/30/60/90; prior-priced 180/365 are excluded — they have no support of their own), i.e. flat-extrapolation, which may understate risk → recalibrate. Pages once per **episode** (the condition is the tenor set, not the per-tick `x_norm`): again if the set widens, silent across container restarts, and again only after the condition has cleared and come back.
- **⚠️ RPC quorum degraded** — a pricing read ran on a single trusted provider (mode `warn`); cross-checking is off until a second provider is back.
- **⚠️ RPC quorum outlier** — a majority carried the read while one provider was down, lagging, or outvoted (byte-mismatch). The tick proceeded; a persistently outvoted provider is broken or lying — investigate. Paged once per provider per **reader** (the adapter read and each poster read hold their own dedup, so one bad provider can page up to a few times per tick, never once per batch).
- **⚠️ Posted rate clamped** — the poster clipped a live post to the oracle's `maxRateChangeWad` / absolute bounds. Either the market genuinely jumped or a model input was bad — verify which.
- **🚨 Quorum mismatch** — two trusted providers returned different data for the same pinned block (via the standard pipeline-failure page). Treat as an incident: one provider is forked, corrupted, or compromised.

## RPC Quorum (pricing-read integrity)

A pricing read feeds an on-chain post, so it never trusts a single RPC provider. The core is a **generic, protocol-agnostic primitive** in `data/quorum.py`, designed to be shared across lambdas (and to port cleanly to TypeScript):

```python
fetch_quorum_response_rpc(calls, quorum_number) -> QuorumResult
```

The caller constructs raw calldata (`QuorumCall(to, data, block)` — any contract, any protocol); the primitive probes the **trusted providers only** (QuikNode primary + Alchemy + Uniblock — the public tier is banned from pricing reads), requires them to be genuinely **independent backends** (two URLs on one provider never form a false quorum), pins one **anchor block** `confirmations` behind the *quorum_number-th highest head* (per-network in `config.json`; with two providers this is the old `min(heads) − confirmations`) whose **hash and timestamp must match on a unique majority** of at least `quorum_number` providers, executes every call on every provider *at that block*, and requires **byte-identical** responses from that majority. A provider that is unreachable, can't serve the anchor, or returns different bytes is **outvoted** — reported as an outlier (Slack warning) while the majority carries the read — so a single provider hiccup no longer skips the tick. With no unique majority (a 1-v-1 disagreement or an N-way split) the read **fails closed**: a bad value still needs `quorum_number` independent backends to corroborate it. It returns either the validated response bytes or an **error code** — `no_provider` / `insufficient_providers` / `same_backend` / `header_mismatch` / `stale_anchor` / `response_mismatch` / `call_failed` — with forensic detail; the policy of what to do about a failure stays with the caller. Threading `result.providers` / `result.anchor` into subsequent invocations keeps every batch of a run on the same providers at one coherent read block.

**Same-block calls go out as one Multicall3 `aggregate3`** (`data/quorum.py::execute_calls`, at most `MULTICALL_MAX_CALLS` per request, with an explicit `MULTICALL_GAS` so a view that try/catches an inner call is never starved into reporting "invalid"). A member's returnData on success is byte-for-byte its direct `eth_call` answer, so the byte comparison above is unchanged. Only successes are taken from a multicall: a failed member, or a multicall that fails outright, is re-run as a direct call, so every error the executor raises is the direct call's own. `scripts/multicall_equivalence.py --event deploy/schedules.prod.json` records a real tick per enabled oracle and replays every batch on every trusted provider as direct calls vs aggregate3 vs `execute_calls`; re-run it after any change to the executor or to the reads.

Uniblock differs from the other providers in shape: the chain is selected by a `?chainId=` query param (not a subdomain) and the API key travels in an `X-API-KEY` header (`UNIBLOCK_API_KEY`, env → Secrets Manager), never in the URL. With `UNIBLOCK_API_KEY` unset the pool simply stays at two providers.

**Uniblock is an aggregator, so its upstream is pinned.** Left to auto-route it may serve a request from Alchemy or QuickNode — and agreement with an upstream we already read directly is the same backend voting twice, invisible to the quorum's domain-based independence check. The pin is per network in `config.json` (`networks.<net>.uniblock_provider`, e.g. `"Chainstack"` on mainnet), with a per-network env override `UNIBLOCK_PROVIDER_<NET>` for a one-off (no global knob — upstream chain coverage differs by chain). `""` means **Uniblock is not a quorum member on that network** — an unpinned, auto-routed endpoint is never admitted to the trusted pool, because the API key is shared across networks and a network without a pin would otherwise join auto-routed the moment the key exists. Rules, enforced in `config.py`: names are **case-sensitive** (`chainstack` gets an HTTP 400 from Uniblock, so it is refused up front); `Alchemy` and `QuickNode` are refused as pins; an unknown name is refused. A refused or empty pin **leaves Uniblock out of that network's pool** (2-of-2 continues; refused pins log an error) — it never routes blind. Known-bad upstreams: `dRPC` answers head queries but returns `-32600` for `eth_getBlockByNumber` / `eth_call`; `Infura`, `BlockDaemon`, `OnFinality`, `AllThatNode` are not enabled on our key.

**Verify a pin before deploying it** — needs a real `UNIBLOCK_API_KEY`:

```bash
cd packages/lambdas/pricing_oracle_victory
python scripts/probe_uniblock_provider.py --network mainnet             # the configured pin
python scripts/probe_uniblock_provider.py --network base --provider Dwellir
```

It exits non-zero on any `BLOCK`. It checks that a request pinned to a nonexistent upstream is *rejected* (if it succeeds, `provider=` is being ignored and no pin is real), then that the pinned route serves `eth_blockNumber`, the anchor header (hash must match our QuikNode primary), `eth_call` at the anchor, and `eth_call` at the far end of the 24h window the tick reads. Mainnet → Chainstack was verified 2026-09-22; Base has not been probed yet.

The Aave layer (`data/aave_live.py`) is split to match: pure encode-calldata / decode-bytes functions plus read flows written against an executor, so the same code serves the quorum path, the legacy single-provider path, and ad-hoc scripts. The adapter applies the mode policy: any disagreement fails the tick closed — no post, Slack page naming the exact call and both providers' bytes. A skipped tick is cheap — the heartbeat is 2h against the oracle's 6h `maxAgeSec` — while a post from a lying provider is exactly the attack surface this exists to remove.

The anchor is also **freshness-bounded**: its block timestamp (cross-checked between providers alongside the hash) must be within `QUORUM_MAX_ANCHOR_AGE_SEC` (default 15 min) of the wall clock, so a provider whose head is lagging — or deliberately reporting a stale head — cannot drag pricing onto old market state. Staleness fails the tick closed in every quorum mode.

`RPC_QUORUM_MODE` (runtime-tunable, no redeploy):

| Mode | Behavior |
|------|----------|
| `require` | Majority agreement (2-of-3 with Uniblock configured, else 2-of-2) or fail closed. **Default when `CONTRACT_WRITES_ENABLED=true`.** |
| `warn` | Single trusted provider tolerated (Slack warning per tick). Emergency lever for a sustained provider outage; also the default in dry-run contexts so local runs without an Alchemy key still work. |
| `off` | Legacy single-provider fallback ladder (includes public RPCs). Local/dev escape hatch only. |

The post side (signer precheck, oracle-state read, tx submission) still uses the full fallback ladder — those are liveness concerns; the contract validates the actual post.

## Run Archive (S3)

Each market tick — posts *and* gate-skips — writes one JSON record to `s3://$RUN_ARCHIVE_BUCKET/victory_runs/<env>/<market>/<YYYY-MM-DD>/<ts>_<anchorblock>.json` (`<env>` = the lambda's `ENVIRONMENT`, so dev and prod records stay isolated inside the shared bucket; local runs write under `local/`): quorum mode/result, anchor block + hash, the raw `(block, debt, available)` samples from the provider, IRM params, `u_incept`, computed quotes (per tenor: both posted sides, the named parts that add up to each — see *Posted breakdown* — the composition mode and the baseRate they compose onto; the chain only ever sees the sum, so this is the breakdown's one record), the post/skip decision, the final (post-clamp) WAD vectors, and the tx hash. Because reads are pinned to an anchor block, any archived run can be re-verified later against any archive node. CloudWatch only keeps ~14 days; this is the permanent forensic record.

Writing is **best-effort**: an S3 failure logs a warning and never blocks the post path. Unset `RUN_ARCHIVE_BUCKET` → archival is disabled entirely (one startup log line).

**Daily digest** (`monitoring/digest.py`): the first invocation after `DIGEST_AT` local time in `DIGEST_TZ` (default **08:30 America/New_York**) reads the archive for the 24h that just ended and posts ONE Slack message for the environment — per market: ticks, posts by kind (bootstrap/drift/heartbeat), failed and clamped counts, utilization range, each tenor's current quote with its day range, alert kinds seen (`irm_change` / `aave_pool_change` appear on the day they paged), and a loud line for an oracle with no archived ticks. The markets are the enabled entries of `deploy/schedules.<env>.json` (the file ships in the image for this), not the archive's folders: a folder outlives a renamed or retired oracle and the prefix also holds `alert_baselines/`, so a listing would flag dead names forever. Since routine posts no longer card, this is the "does it look normal" surface. Enabled by default in **prod only** (`DIGEST_ENABLED=true|false` overrides). The window is leased by writing `victory_runs/<env>/digest/<local date>.json` with `IfNoneMatch="*"`, so the per-chain invocations that fire together post it once; the marker becomes a receipt only after Slack accepts the message, and a lease with no receipt after 20 minutes (S3 read failed, Slack refused, invocation timed out) is taken over by a later tick — a transient failure costs at most a duplicate, never the day's digest. A missed tick at the digest time is caught by the next one. Ticks that crash before the post (signer precheck, RPC read, quote computation) are archived as failed ticks so the failed count is honest. Windows are contiguous across DST (each ends at the local digest time).

All S3 access — archive writes, the alert memory, the digest — goes through one client (`output/archive.py`) with bounded timeouts (3s connect, 5s read, two attempts), so a slow S3 costs seconds of observability, never the post. The same bucket also persists the **alert dedup memory** at `victory_runs/<env>/alert_state.json` (see `monitoring/alert_state.py`): the alert conditions already paged are loaded once per container and written back after each **delivered** page, so a persistent condition pages exactly once instead of once per container recycle. Two flavours: acking-style conditions (`irm_change`, `aave_pool_change`) are acknowledged by the page itself — the paged values are stored with their delivery time as the market's baseline in `alert_baselines/<market>.json` next to it (one object per market, re-read every tick since any warm container may run the next one; copies merge by delivery time, newest wins) and the condition is dropped from the tick once paged; episodic conditions (`flat_extrapolation`, `persistence_drift`) are forgotten on the first tick the kind is absent, so each new episode pages once and an escalation within an episode (a wider tenor set, another doubling of the drift) pages once more. Entries expire after `ALERT_STATE_TTL_DAYS` (default 30) so an identical condition genuinely recurring later still pages. Guardrails, all in the duplicate-not-silence direction: a page Slack didn't accept is never recorded as paged; a failed S3 *load* disables durable dedup until a load succeeds (never overwrites good state with an empty set). Reading the state needs `s3:GetObject` plus `s3:ListBucket` — without ListBucket, S3 reports a missing object as AccessDenied, making every fresh deploy indistinguishable from broken permissions (step 2 below grants all three). Known accepted quirk: saves are last-writer-wins, so if you delete the state file to force a re-page, a still-warm container may re-upload its snapshot — cycle the lambda (redeploy or config touch) to clear warm memory too. Also note the state file lives inside the run-archive prefix: an S3 lifecycle rule expiring `victory_runs/` (natural hygiene for the append-only run records) deletes the dedup memory with it — scope any such rule to exclude `alert_state.json`.

One-time infra setup (needs AWS admin):

```bash
# 1. create the bucket (private by default)
aws s3 mb s3://kairos-victory-runs --profile kairos

# 2. the lambda's execution role (see "IAM: execution role" below) already
#    carries the bucket grants — writes for archive + alert state + digest
#    marker; reads + list under victory_runs/ (the daily digest reads the
#    run records and its own marker, the alert dedup reads its state file).
#    ListBucket is what makes S3 return 404 instead of AccessDenied for the
#    not-yet-existing state file on a fresh deploy. deploy.sh re-applies the
#    policy from deploy/iam/victory-oracle-role-policy.json on every run.

# 3. point the lambda at it (merge into the existing env var set — see deploy notes)
#    RUN_ARCHIVE_BUCKET=kairos-victory-runs
```

## IAM: execution role

The Victory lambdas (`dev-`/`prod-risk-premium-oracle-aave-v3-usdc-borrow`) run on their **own** execution role, `kairos-lambda-victory-oracle-role`, shared with nothing else. Three documents under `deploy/iam/` define it and are the source of truth:

| File | Applied to | What it does |
|------|-----------|--------------|
| `victory-oracle-role-trust.json` | role trust policy | Only `lambda.amazonaws.com` may assume it, and only on behalf of the two Victory function ARNs (`aws:SourceArn`) in this account. Another lambda pointed at this role fails to start. |
| `victory-oracle-role-policy.json` | inline policy `VictoryOracleAccess` | `kms:Sign`/`GetPublicKey`/`DescribeKey` on the oracle signer key only; `secretsmanager:GetSecretValue` on `kairos/lambda/crank-oracles/*` only; S3 `PutObject` and `GetObject` under `victory_runs/*`, `ListBucket` scoped to the `victory_runs/` prefix. Nothing else. |
| `oracle-signer-key-policy.json` | KMS key policy on `alias/kairos-oracle-signer` | Allows sign/public-key/describe for this role and **explicitly denies `kms:Sign` and `kms:CreateGrant` to every other principal** — including account admins. The account root keeps `kms:*` for key administration (policy edits, rotation, deletion) but cannot sign either. |

Net effect: the oracle key can only ever be exercised by code running as one of the two Victory functions. The keeper key has the same shape on its own role (`kairos-lambda-kms-signer-role`); the two roles share no permissions.

`deploy.sh` re-applies the inline policy on every deploy. The trust policy and key policy are one-time admin operations:

```bash
# create / update the role (one-time)
aws iam create-role --role-name kairos-lambda-victory-oracle-role \
  --assume-role-policy-document file://deploy/iam/victory-oracle-role-trust.json --profile kairos
aws iam attach-role-policy --role-name kairos-lambda-victory-oracle-role \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole --profile kairos
aws iam put-role-policy --role-name kairos-lambda-victory-oracle-role --policy-name VictoryOracleAccess \
  --policy-document file://deploy/iam/victory-oracle-role-policy.json --profile kairos

# lock the oracle key to this role (one-time; re-run after any edit to the file)
aws kms put-key-policy --key-id alias/kairos-oracle-signer --policy-name default \
  --policy file://deploy/iam/oracle-signer-key-policy.json --profile kairos
```

**Adding a Victory function** (new market lambda, renamed function): add its ARN to `victory-oracle-role-trust.json` and re-run `aws iam update-assume-role-policy` *before* the first deploy, or the function cannot assume the role. **Never** add a non-Victory function ARN there, and never grant this role anything the oracle does not itself call.

## Environment Variables

### Posting policy

| Variable | Description | Default |
|----------|-------------|---------|
| `POST_INCREASE_THRESHOLD_BPS` | Drift trigger for premium *increases* (bps, per tenor×side) since last post | `5` |
| `POST_DECREASE_THRESHOLD_BPS` | Drift trigger for premium *decreases* (asymmetric, conservative) | `15` |
| `HEARTBEAT_HOURS` | Max interval between posts regardless of drift | `2` |

### Read integrity & archival

| Variable | Description | Default |
|----------|-------------|---------|
| `RPC_QUORUM_MODE` | Pricing-read quorum strictness: `require` / `warn` / `off` (see [RPC Quorum](#rpc-quorum-pricing-read-integrity)) | `require` when `CONTRACT_WRITES_ENABLED=true`, else `warn` |
| `UNIBLOCK_API_KEY` | Third trusted quorum provider (X-API-KEY header auth; env → Secrets Manager). Unset → the pool stays QuikNode + Alchemy | _(unset)_ |
| `UNIBLOCK_PROVIDER_<NET>` | One-off override of the upstream Uniblock is pinned to on that network (case-sensitive; see [RPC Quorum](#rpc-quorum-pricing-read-integrity)). Per network only. Empty → `config.json` value; no pin at all → Uniblock is not a member on that network | _(unset → config.json)_ |
| `QUORUM_MAX_ANCHOR_AGE_SEC` | Max age of the pinned anchor block — a lagging/lying provider head fails the tick closed (all quorum modes) | `900` |
| `RUN_ARCHIVE_BUCKET` | S3 bucket for per-run forensic records and the persisted alert dedup memory (see [Run Archive](#run-archive-s3)) | _(unset → archival off, alert dedup in-memory only)_ |
| `ALERT_STATE_TTL_DAYS` | Age at which persisted alert-dedup entries expire (identical conditions re-page after this) | `30` |
| `APP_URL` | Internal app host for the post card's Dashboard link (`/tools/risk-premium?chain=…&oracle=…`) | `https://dev.kairosswap.com` |
| `POST_CARD_MODE` | Slack post card: `notable` (first post / clamped / anomaly / recovery only; dry-run never) / `all` (every post) / `off` (see [Slack & Alerts](#slack--alerts)) | `notable` |
| `DIGEST_ENABLED` | Post the daily digest from the run archive (see [Run Archive](#run-archive-s3)) | `true` when `ENVIRONMENT=prod`, else `false` |
| `DIGEST_AT` | Local time (`HH:MM`) the daily digest is due; covers the 24h ending then | `08:30` |
| `DIGEST_TZ` | IANA zone for `DIGEST_AT` | `America/New_York` |

### Per-oracle settings

Nothing per oracle lives in env. Addresses, tenors, the IRM-alert baseline, posting bars and signal tuning are fields of the entry in `deploy/schedules.<env>.json` (see [Per-oracle knobs](#per-oracle-knobs)) and arrive in the event payload. `SLACK_WEBHOOK_URL`, `ETH_NODE_URL_<NET>`, `MIN_SIGNER_BALANCE_ETH_<NET>` (override of `config.json networks.<net>.min_signer_balance_eth`) and `SWAP_CORE_<NET>` are per **chain**, and stay env/secrets (`deploy.sh` sets `SWAP_CORE_<NET>` from the hardhat deployment artifacts).

### Deployment

| Variable | Description | Default |
|----------|-------------|---------|
| `SECRET_NAME` | AWS Secrets Manager secret | `kairos/lambda/crank-oracles/dev` |
| `AWS_REGION` | AWS region | `us-east-1` |
| `KMS_ORACLE_SIGNER_KEY_ID` | KMS key ID for EIP-712 signing and tx signing (one key for every oracle on every chain) | _(from secret)_ |
| `CONTRACT_WRITES_ENABLED` | `true` → live posts; anything else → dry run (an event may override with a JSON `dry_run` / `enable_writes` bool) | _(unset → dry run)_ |
| `ENVIRONMENT` | `dev` / `prod`; tags metrics, the archive prefix and the Slack footer | `dev` |
| `SWAP_CORE_<NET>` | Kairos SwapCore proxy on that chain, one per chain; required by any entry with a `settlementGate` or `inventoryLean` block. `deploy.sh` sets it on create and on every merge from `packages/hardhat/deployments/<net>/SwapCore.json`; an explicit value in the deploy environment wins | _(from the artifact; unset → entries with a gate or lean fail at build)_ |

### Event contract (what a schedule delivers)

```jsonc
{"network": "base",                                  // one chain per invocation
 "oracles": [{"riskPremiumContract": "0x…", "modelKey": "aaveUsdcBorrow",
              "tenors": [1, 30, 60, 90, 180, 365], /* optional knobs */}],
 "dry_run": true}                                    // optional JSON bool
```
A single-entry form (`{"network", "modelKey", "tenors", "riskPremiumContract", …}`) is accepted for manual invokes. An empty or old-style event fails closed and pages — a stale schedule cannot silently run.

### Source chain (where Aave is read)

Aave V3 Pool / PoolDataProvider per network live in `data/aave_live.py`
(`AAVE_DEPLOYMENTS`, mirrored from `@bgd-labs/aave-address-book`); the reserve
asset is `config.json networks.<net>.assets[<model.asset>]`. These are constants, not
env vars — the adapter resolves them from the entry's `network` and model.

## μ Table

`models/premium_table_aave_mainnet_usdc.json` is a **committed build artifact** baked into the Docker image — the Lambda only reads it, never refits. It is calibrated offline by `models/calibrate_aave.py` (pandas/numpy, run from a notebook / dev env, not in the Lambda runtime).

### Tenor coverage

Posted tenors (`TENORS_DAYS`, must equal the oracle's `tenorBuckets` or `postRiskPremiums` reverts `TenorMismatch`): **1, 30, 60, 90, 180, 365**.

- **Calibrated** (`CALIBRATED_TENORS_DAYS` = 1/30/60/90) — real cells in the μ table. 1d is genuinely calibrated; a 1-day forward window barely moves, so its premium is **floor-dominated** across the operating range, with signal only near full utilization (its `>+50` cell is populated — short windows reach the recent stress tail that 60/90 truncate).
- **Prior-priced** (180/365) — **not** calibrated. Window-mean dilution + thin, heavily-overlapping samples make a credible fit impossible (realized dispersion actually implies a *lower* premium with tenor). Each reuses an anchor tenor's μ cells (`ANCHOR_TENOR_DAYS` → 90d) and adds an additive markup per side, *after* the floor: `premium = max(engine(90d cells), floor) + markup`.
  - Default markup is **0** on both sides (was +100bp at 180 and +200bp at 365 as a v1 safety cushion; dropped with the move to the 80% level, since realized dispersion supports no positive markup). Env-overridable per side via `TENOR_MARKUP_<days>_<UP|LO>` — the knob stays for a term-structure/vol charge if one is ever sized.
  - The only cross-tenor invariant held is `prior-priced ≥ its 90d anchor` (markup ≥ 0) — **not** global tenor-monotonicity (the term structure is non-monotone in tenor on both sides of the kink by design). The "outside calibrated support" alert is scoped to calibrated tenors only (180/365 have no support of their own).

### Calibration — episode-weighted μ

The μ cells are the `lo`/`hi` quantiles of the **time-averaged** forward path delta — q(1−level) and q(level), with `level` stamped in the table (**0.90**, i.e. an 80% two-sided interval, since 2026-10; 0.95 before) — split into below-kink (`Δ_below`) and above-kink (`Δ_above`) parts. The forward windows overlap hourly and are heavily autocorrelated, so one stress episode of `R` correlated inception-hours is only ~`max(1, R/T_h)` *independent* observations, not `R`. A naive quantile lets a single episode's **dwell-time footprint** (how long util happened to sit in a bucket, not event frequency) inflate a sparsely-dwelt bucket's upper quantile — and makes adjacent buckets disagree (the closer-to-kink bucket reading *less* risky than the further one — backwards).

So each window is weighted `w = max(1/R, 1/T_h)` (`_cluster_weights`) and the quantile is weighted (`_wquantile`): one episode counts ~once, the spike collapses, and the cross-bucket curve becomes a smooth rise-to-kink from the de-biased data itself — no runtime shaping needed. `n` stays the raw window count (gating is on raw `n`); `n_eff` is written as a diagnostic only and dropped on load. This is a **bias-variance choice** (with ~1 stress episode the tail is irreducibly uncertain), validated out-of-sample — see [Validation](#validation-holdout-backtest).

### Lookup (smoothed)

The Lambda **linearly interpolates** between adjacent μ cells at query time, anchored at each cell's empirical `x_norm_mean` (the mean of `x_norm` over calibration samples that fell in the bucket). Cells with `n < N_MIN` are excluded from the interpolation; if `x_norm` falls outside the populated anchor range, the lookup flat-extrapolates from the nearest populated cell and emits an info log.

This makes the premium curve continuous in `u_incept` — small utilization moves produce small premium moves, and bucket-boundary crossings no longer cause cliff jumps that would otherwise trip the on-chain `maxRateChangeWad` cap.

### Regime premium (IRM-change add-on)

Each bucket cell additionally carries `regime_pos` and `regime_neg` — APR-space add-ons compensating LPs for the risk that Aave gov shifts the IRM mid-swap. They're added to `up_apr` and `lo_apr` respectively after the smoothed μ-based premium, and are interpolated alongside μ values by the same `_interp_cell` logic — so the regime add-on is continuous in `u_incept`, no cliffs.

Calibrated by `compute_regime_premium` per (util-bucket, tenor) from the **wedge** integral: the time-averaged rate gap between the realized rate path (per-block live IRM applied to realized utilization) and the priced rate path (entry-IRM applied to the same realized utilization). Zero on windows that don't cross an IRM regime boundary; positive when slopes drifted up, negative when down.

Each cell charges only **one side** — whichever direction Aave gov has historically leaned in that regime. Above-kink buckets typically fire `regime_pos` (gov raises slopes under stress); below-kink typically fire `regime_neg` (gov lowers in slack). The minority direction returns 0, on the (empirically-supported) view that the rare opposite-direction event is negligible.

The per-cell value is the **mean of the signed wedge** clipped to non-negative — actuarially fair expected per-swap regime cost. Unlike μ (which uses tail quantiles of a continuous-path distribution), regime uses the mean because the distribution is discrete-event: most windows have no IRM change at all, so `mean(wedge) = P(event) · E[wedge | event]` already folds event probability into the value.

The regime mean is deliberately **equal-weighted** — episode-weighting (applied to the μ tails) is *not* applied here. A mean's correct reference is calendar-uniform entry (every historical hour is one possible swap-entry time), so down-weighting clustered episodes would bias the expected cost *down* for time-clustered stress risk — i.e. under-protect exactly the scenario regime⁺ exists for. (Measured, when the tail variant below was trialled: episode-weighting the regime quantile cost 4 net cells of coverage for the same spread.)

#### Accepted risk: this is the one component priced at an average

Everything else in the premium is a tail quantile (p95 at the time, p90 now); the regime add-on is a mean. That is a **deliberate commercial choice against a measured risk**, taken 2026-08-13, and it is the single most likely thing to be revisited. Measured on the full panel (2023-01-27 → 2026-08-12), quoting every historical window under the IRM live at the time and asking how often the posted premium covered the realized move:

| statistic | worst-cell coverage 60d / 90d | cells short of 95% (of 24) | cost vs mean (60d / 90d) |
|---|---|---|---|
| **mean** (shipped) | **0.80 / 0.82** | 10 | — |
| p85 | 0.90 / 0.94 | — | +35% / +75% |
| p90 | 0.91 / 0.94 | — | +64% / +98% |
| p95 | 0.97 / 0.96 | **0** | +115% / +149% |

In the worst cell the pool fails to cover roughly **one swap in five**. Closing that costs 35–115% of quoted spread; at 90d the p95 quotes a payer **7.74% against a 3.50% pool rate**, judged too wide to trade. Revisit with this table rather than from scratch.

Three riders:

1. **The estimate over-reacts to recent calendar time.** Two governance-free months cut 60d `[+20,+50)` from 343.6 → 241.2bp. The *direction* is legitimate — quiet evidence really does lower `P(event)` — but the *size* is not: those ~85 new windows are one continuous stretch, worth ~1.25 independent observations at a 60d tenor, and a mean weighs them as 85. Expect symmetric over-reaction upward after a busy stretch. A quantile is near-immune over the same window (547.6 → 546.4bp); that stability, not the level, is what was traded away.
2. **A latent gap it happens to hide.** Any statistic above p75 drives the quoted bid **negative** in the deep-slack buckets (`<-50` at 60d, `[-50,-20)` at 90d), because the Aave engine has no non-negative bid clamp — Morpho's adapter has had one all along (`bid_cc = max(0.0, bid_cc)`). The mean is simply the only setting that doesn't expose it. Fix that clamp *before* raising this statistic.
3. **It is the only term in the premium that does not travel across IRMs.** μ is calibrated in *utilization* space (`d_util_*`) and multiplied by the LIVE channel slopes at runtime, so it rescales itself when governance moves the curve. The regime wedge is calibrated in *rate* space (`realized_rate − priced_rate`, bp) and added **unscaled** (`_sided_dispersion`: `slope·Δu + regime`). It therefore misprices in BOTH directions as the curve moves — too high when the curve flattens, too low when it steepens — and recalibration cannot fix it, because the units are wrong rather than the numbers.

   Currently it points toward OVER-charging: the wedge averages 34 regimes spanning `r1` 0.04→0.12+, and today's `r1` is 0.04, so a number drawn mostly from steep-curve eras sits on top of a flat one. This also explains the walk-forward breach pattern — clustered in 2024 under `r1 = 0.09–0.12`, worst 378bp; nearly gone by 2025Q3–Q4 (worst 14–20bp) on the same wedge and a flatter curve.

   Consequence for the decision above: the slack-side under-coverage measured out of sample was a steep-curve phenomenon, and buying insurance against it at today's `r1` would stack conservatism on conservatism. **Accepted, unfixed, deliberately.** The real fix is to normalize the wedge per unit of channel slope (or into utilization-equivalent space) so it rescales like μ — after which this rider, and the accept/price argument it sits under, mostly dissolve. NOT attempted here and NOT validated; it is the highest-value open item on this model.

### Runtime priors

Applied in `risk_premium.py` at lookup time — the μ table stays pure data.

- **Re-anchored lo above the kink** — the bid is pulled toward `kinkRate − dispersion` via the structural reversion drift `base − kinkRate ≈ r2·x_norm` (r0/r1 cancel, so no rate level is needed — the engine stays slope-only). The drift is added in **APY space** (outside the `exp`) so its convexity doesn't outgrow baseRate and bend the bid down; `dispersion` is the full engine lo frozen at the kink, so lo is **continuous across U***. Result: an approximately-flat bid with a small (~0.1–0.2pp) **upward** slope — the right direction for partial (~94%, not full) reversion.
- **Reachable-range bound** (`_reachable`) — each interpolated Δ quantile is clamped to the range the inception state can mechanically reach (`Δ_above ≥ −max(u₀ − U*, 0)`, `Δ_below ≤ max(U* − u₀, 0)`, plus the two outer bounds). A bucket quantile pools rows with different `u₀` and the lookup blends two anchors, so at the kink the blend carried the first above-kink bucket's downward excess quantile onto a state that has no excess to lose — charged on every bid at the kink and, through the re-anchor's frozen dispersion, on every bid above it (USDC at kink 94%, slope1 4.5%, slope2 10%, 20bp floor: 17/15/13bp of posted `lo` at and above the kink at 30/60/90d, 6.5bp at 1d; the mirror on the offer below the kink is 3–4bp). Zero parameters, no recalibration.
- **Per-side floor** (`FLOOR_PREMIUM` 50bp, or the entry's `minWidthBps`) → minimum quoted width per side. Inside a kink anchor the floor carries the base's shortfall too (`kink_shortfall_cc`: kinkRate − base below the kink on the offer, base − kinkRate above it on the bid), so a floor that binds at the kink pins the posted side at kinkRate ± floor instead of letting it track the base inside the anchor. What it covers, measured 2026-10 (research/imbalance_center `floor_edge.py`, `floor_edge_kink.py`): the posted premium's staleness (≤ 5bp under the posting policy) and the settlement share of the strike's known drift where no kink anchor engages (≈ 7–15bp at 30d). The strike-path edge on early exit is a separate charge.
- **Regime monotonicity** — regime⁺ non-decreasing in u (hikes likelier under stress), regime⁻ non-increasing (cuts likelier in slack), as a cummax over the populated anchors (exactly equivalent to a grid cummax for a piecewise-linear interpolant). Stops a censored single-episode cell from erasing neighbours' risk.

### Known behaviors & waivers

**Features, not bugs** (don't "fix" them):
- **30d bid-offer spread exceeds 60d just below the kink** — near the kink the breach channel dominates, and a transient breach is experienced ~undiluted by a short tenor but averaged down over a long one. Away from the kink the normal (shorter = tighter) ordering returns.
- **90d regime⁺ < 60d above the kink** — regime⁺ ≈ P(catch a discrete gov change) × E[averaged wedge]: catch-probability rises to ~60d, then the bounded persistent wedge amortizes over a longer horizon. (Partly confounded with the 90d under-sampling below; self-heals on recal.)
- **The premium *decomposition* bumps just above the kink** (μ⁺_above fading while regime⁺ ramps) — but the *offer itself stays monotone*. Decomposition-only, guarded by the offer-monotonicity property test (assert, don't ratchet).

**Accepted waivers:**
- **Bid above the kink is approximately flat, not exact** (~0.1–0.2pp upward slope) — exact flatness needs the tenor-bumped drift, which needs `r0` + the bump, i.e. it would have to be computed on-chain. We keep the engine level-agnostic and accept the small (right-direction) slope.
- **Above-kink drift staleness** — the drift uses the posted `u_incept`/IRM, so above the kink the flat-bid is only as fresh as the 15-min posting cadence; in fast above-kink stress the error is `r2·Δx_norm`. Mitigation: **raise posting frequency under stress** (bounded by the on-chain `minUpdateIntervalSec`), not an on-chain drift.
- **~5bp bid notch in the kink region** — an era-mix below-kink artifact; the property test tolerates ≤5bp.
- **Thin effective-n far from / far above the kink** (e.g. `>+50` ≈ 1 independent obs) — raw-n gated by design, so sparse *stress* cells keep their noisy-but-real signal instead of being extrapolated away; backstopped by the floor.
- **90d above-kink cells under-sampled** — 90d windows containing the 2026 episode have not matured; self-heals as windows expire and the table is recalibrated.

### Validation (holdout backtest)

`calibrate_aave --cutoff` calibrates pre-cutoff, prices the held-out inceptions, and measures band-breach vs the design target (5% per side when these were run at level 0.95; 10% at today's 0.90):
- **In-distribution** (calm holdout): breach **1.5–3.9%** — at/under target; episode-weighting tracks or marginally beats the hard estimator.
- **Out-of-distribution** (hold out the 2026 stress): breach **22–50%** — like any historical quantile model, it cannot price a move bigger than anything in its training window.

Production uses the **full panel** (includes 2026), so it is *not* blind to that stress — but it would be caught out by the *next* unprecedented one. Hence the **floor + triggered recal + on-chain min-premium are load-bearing, not optional**, and **volatility conditioning is the top V2 priority** (widen bands on current vol rather than waiting for the move to enter history).

### Recalibrate

```bash
python -m models.calibrate_aave \
    --vbi   /path/to/variable_borrow_index.csv \
    --util  /path/to/utilization.csv \
    --irm   /path/to/irm_regimes_full.csv \
    --output models/premium_table_aave_mainnet_usdc.json
    # --level 0.90   (default; per-side coverage, stamped into the table)
```

Triggers:
- **Aave IRM governance change** affecting USDC `u_kink`, `slope1`, or `slope2`.
- **Utilization / volatility spike (a new stress)** — recalibrate within days, not the default cadence, so the stress enters the table promptly while the floor + posting-frequency backstops carry the gap (V2: trigger automatically).
- Persistent flat-extrapolation log lines (`x_norm=… outside populated anchor range`) — signal that the populated bucket support no longer covers the current operating regime.
- Quarterly cadence as a default.

## Morpho band tables

`models/premium_table_morpho_mainnet_*.json` are the Morpho engine's committed artifacts (schema `kairos.premium_table.morpho.v2`, supply `…morpho.supply.v2`), built offline by `models/calibrate_morpho.py` from the datakit hourly panel. One empirical band per (tenor, state bucket) in anchor units (scaled by rateAtTarget in CC), read by both sides: the offer takes `total_move_hi`, the bid `total_move_lo`, each sign-gated around the live rate. The adapter docstring (`adapters/morpho/adapter.py`) is the model reference.

### Level and anchor factor

- **`level`** is the per-side coverage the band quantiles are cut at (`hi = q(level)`, `lo = q(1 − level)`). It is stamped into the table and its content hash, and the loader refuses a table without one (a v1 table, with `p05/p95` cells and no level, is refused by schema). The cbBTC/USDC borrow table ships at **0.90** (an 80% two-sided interval), the same decision as the Aave tables, made on the every-state scorecard (breach rate and loss when breached per side; `research/imbalance_center/scripts/score_morpho_states.py`). This is the one conservatism knob.
- **Anchor factor** (`--anchor-factor`, k in `1 + k/√(indep + 0.5)` on the anchor-drift band) defaults to **0**: the observed quantile as cut. It was a second conservatism knob padding most at the long tenors, and the anchor series saturates past 90d, so it bought nothing the level does not. `--anchor-factor 0.5` reproduces the earlier tables' widths.
- The supply table and the wBTC/USDC and wstETH/USDC tables (benchmark members) still carry **0.95 / factor 0.5**, their pre-reduction numbers under the new cell names, until each has its own scorecard. Every table says which it is (`level`, `anchor_conservatism.k_cons`).

### Tenor coverage

The table carries **1/30/60/90d**. **180d and 365d read the 90d cells** (`ANCHOR_TENOR_DAYS`; on the 2026-09-01 panel they rest on 3 and 1 independent windows) plus a per-tenor, per-side markup in the posted basis that defaults to **0**, env-overridable as `MORPHO_TENOR_MARKUP_<days>_<UP|LO>` (decimal, e.g. `MORPHO_TENOR_MARKUP_365_UP=0.005`; a negative or non-finite value is ignored). The markup is added after the floor, outward on each side, the same place the Aave engine adds its own. The loader refuses a table that carries 180d/365d cells (an older shape the engine would silently ignore) or lacks the 90d cells. The calibrator still builds and prints the long tenors' own cells for comparison; it does not ship them.

### Guards

Both sides carry the **kink anchor** (the same guard as the Aave engine's, both sides, a `max`): neither quote may beat the one we would post at the anchor state (err 0), struck at that state's quote rather than the bare anchor rate. It is enforced on the CC band and again on the posted number after the floor and the center shift, so the pushed side never posts below the target-state premium even where the minimum width binds. Each side carries a **stress floor** for the held pin that hurts it: the offer for a pin up (err above +0.35, full at +0.60), the bid for a pin down (the mirror: err below −0.35, full at −0.60), both pulling toward the term average of that pin held for min(0.4T, 14d) then released. Both are inert on every state the 2025+ panel produced. The bid's thin-data ramp was retired with the reduction (above the kink the kink anchor already caps the bid; below it the ramp only withheld the median reversion the sign gate withholds anyway).

### Strike error

The mainnet cbBTC/USDC market strikes on the 24h blend ring (`MorphoBaseRateV1`: baseRate(T) = w(T) × 24h TWAR + (1 − w(T)) × rateAtTarget, clamped to rateAtTarget × [1/4, 4]). The `ring_error` part charges the strike's known move between this post and the next, one-sided per side (the form the Aave utilization engine carried before it moved to cancelling its rings' lag through the `ring` shift, see `strikeErrorOracles`): the ring's interpolation error over the reader's horizon (`data/strike_error.py`, the same reader on the same ring shape, cross-checked against `blendedCcForTenor(1)`) times w(T) (0.24 at 30d, 0.08 at 90d, 0.02 at 365d), plus rateAtTarget's own drift at Λ·err over the entry's heartbeat (the horizon a sub-bar move stands for) times (1 − w(T)): about 6 bp a day at err 0.1 on a 4.7% anchor, so 0.5 bp over 2h. That drift leg runs at the market's spot utilization at the read block (one `market()` call at the pinned anchor), because that is the input the contract projects rateAtTarget with; the band and the center stay on the 24h-implied state. After a jump or a reversal the two states differ in sign, and the 24h one would charge the side the strike is moving away from. The ring leg is charged whether or not the contract's clamp is active (it clamps per tenor after blending and practically never fires; charging through it errs on the safe side). The read is part of the quote: a tick that cannot measure it fails closed. The supply side carries no strike error yet.

### Posted breakdown

The Morpho engine posts through the same composition as the Aave engine (`models.risk_premium._compose_posted`), so a quote's meta carries `parts` with one vocabulary across engines: shift `center` (the IRM rate at the 24h state minus the trailing blend baseRate; Aave's is zero), widths `util_tail` (the band), `kink_anchor`, `stress_floor`, `ring_error` (the strike-error charge; zero on Aave, which cancels the lag through the `ring` shift instead), `floor` (the per-side minimum width, entry `minWidthBps`, 20 bp on the cbBTC/USDC entries) and `markup`, and `clamp`. The parts add up to the posted number exactly. The floor is a minimum band width around the center, as on Aave, not a bound on the posted number: a side whose center sits across the strike by more than its band posts zero. With the floor and the markup at 0 the posted numbers are exactly the CC quote converted once.

### Recalibrate

```bash
# cbBTC/USDC borrow (defaults: --level 0.90 --anchor-factor 0)
python -m models.calibrate_morpho --panel research/data/morpho/mainnet/cbbtc-usdc/derived/panel_1h.parquet
# supply band, and the benchmark members, at their current settings
python -m models.calibrate_morpho --panel …/cbbtc-usdc/derived/panel_1h.parquet --side supply --level 0.95 --anchor-factor 0.5
python -m models.calibrate_morpho --panel …/wbtc-usdc/derived/panel_1h.parquet --level 0.95 --anchor-factor 0.5 --output models/premium_table_morpho_mainnet_wbtc_usdc.json
```

Then re-record the goldens in `tests/test_morpho_quote.py` and `tests/test_morpho_supply_quote.py`. `--cutoff <ISO date>` holds out the tail for an out-of-sample coverage read; production tables use the full panel.

## Lambda Resources & Scaling

- Memory: 3,008 MB (CPU scales with memory; ~200 MB used, model step is numpy-bound — keep)
- Timeout: 600 s — must stay **below every chain's schedule period** (deploy checks) so one tick can never overlap the next on the same chain
- Schedule: one EventBridge schedule per chain, `rate(15 minutes)` by default (self-gated — posts only on a material move or heartbeat)
- Async invoke: retries 0, max event age 300 s (a tick that cannot start in time is dropped and alarmed, never run late)

**Per-chain budget.** A tick costs ≈ 5 s init + the read phase of every oracle + up to ~370 s for a posting oracle's worst-case retry ladder. A quiet 30d oracle reads in a few seconds; a 1d signal oracle walks 96 h of index history, the base-rate ring and the strike-error samples — roughly 70 archive `eth_call`s, each run on all three quorum providers. Two things keep that inside the budget: the providers are called **concurrently** (a batch takes as long as the slowest provider, not the sum — `data.quorum._execute_on_all`), and each client caches `eth_chainId` (web3 v6 otherwise asks it before every `eth_call`, doubling the round trips — `rpc._web3`). Before both, the four mainnet oracles ran ~580 s and the last one in the list (USDT 1d) was killed by the 600 s timeout mid-read. With a 600 s timeout that is one full post ladder plus a handful of oracles per chain per tick; watch `elapsed_seconds` in the tick result before enabling a parked entry. A chain that outgrows that needs a second schedule — and, to keep "one sender per schedule", a second signer key. That is the point where a second wallet is earned; until then, one key.

**Signer.** One KMS key, one address, funded on each chain it posts to (the minimum possible): keep ≥ 0.3 ETH on mainnet (alert at `min_signer_balance_eth`), ≥ 0.02 on Base. Every enabled oracle's signer set must contain it (deploy checks `isSigner`). Moving the contracts to 2-of-3 later adds signing keys only — one broadcaster still pays gas — so it adds no wallets.

**Nonces — defence in depth, not a lock.** Same-chain sends are serialized because one schedule per chain delivers all of that chain's oracles to one invocation. What remains is the accidental overlap (a manual invoke during a tick, a tx a previous invocation left pending). `output/poster.py` makes those self-heal: EIP-1559 type-2 transactions with a per-chain tip floor (`min_priority_fee_gwei`), the nonce read at `pending`, nonce-race send errors (`nonce too low` / `underpriced` / `already known`) handled as cheap re-reads rather than failed attempts, and a receipt that never arrives **replaced** at the same nonce with a ≥ 12.5 % fee bump rather than queued behind. `RESERVED_CONCURRENCY=1` is available as a hard backstop but is OFF by default: it would serialize chains and drop a chain's tick behind another chain's long post.
