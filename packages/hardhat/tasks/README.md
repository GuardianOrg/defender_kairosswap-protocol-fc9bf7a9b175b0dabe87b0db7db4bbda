# Hardhat tasks

Scripts you invoke explicitly per launch (as opposed to `deploy/` chains that run on every `pnpm deploy`).

| Task | Purpose |
| --- | --- |
| `deploy-risk-rate-oracle` | Deploy a `RiskRateOracle` (dual-sided premium store). Run **once per oracle family**. |
| `deploy-risk-premium-wrappers` | Deploy a paired up/lo `UpgradableSidedPremiumOracle` for an existing `RiskRateOracle` at a specific tenor. Run **per market launch**. |
| `deploy-upgradable-wrapper` | Generic single-wrapper deploy (rate / tenor). `--kind=tenor` requires `--convention cumulative\|spot\|spotCompound` — the wrapper's immutable numeric-domain profile; Cumulative-profile wrappers reject/invalidate negative downstream rates (audit L-08). `--kind=rate` takes optional `--require-non-negative` for risk-premium slots. The former `cumulative` kind was removed — an upgradable wrapper must never front an index reference rate (audit finding). |
| `deploy-index-base-rate` | Deploy `CumulativeIndexBorrowAave` + `AaveBaseBorrowRateMinimum` + `IndexBaseRateV1` (ring-buffer TWAR oracle, seeded from archive RPC) + its `RawIndexBaseRateV1` twin + the fixed/`_raw` tenor wrappers. Run **once per launch chain**. |
| `create-markets` | Create prod markets from `prodMarkets.config.ts`. |
| `set-market-fee` | Queue, then activate, `Admin`'s market creation fee (`--amount 100 --token USDC`). Two-step behind `FEE_RATE_TIMELOCK` (3 days): run once to queue, re-run after the timelock to activate. Owner-only, idempotent, `--dry-run` supported. |
| `disable-market-fee` | Zero the market creation fee immediately (no timelock). Owner-only. |

All tasks resolve a downstream / oracle reference either as a 0x-address or as a `hardhat-deploy` artifact name (e.g. `RiskRateOracle_aave_v3_usdc_borrow`).

---

## Risk premium oracle deploy (canonical flow)

The oracle stores upper (BUY_FIXED) and lower (BUY_FLOATING) premiums per tenor, posted in one signed call by the Victory pricing lambda. Each market gets its own pair of side-flagged wrappers reading from the shared oracle. The wrapper's `defaultTenorSeconds` does not need to be a bucket — `BaseTimelockedOracle` interpolates between buckets and flat-extrapolates beyond.

**Important:** the oracle's `tenorBuckets` MUST exactly equal the lambda's `TENORS_DAYS` ([`packages/lambdas/pricing_oracle_victory/models/risk_premium.py`](../../lambdas/pricing_oracle_victory/models/risk_premium.py)) — every `postRiskPremiums` call sends rates for all buckets in order, so a mismatch reverts on the first post. The canonical on-chain default is `(1, 30, 60, 90, 180, 365)` days; the lambda's `TENORS_DAYS` must be bumped (and the μ table recalibrated for the new buckets) before it can post the full set.

### Order

1. **Deploy `RiskRateOracle`** with a real KMS-derived signer set + `tenorBuckets` matching the lambda.
2. **Deploy paired wrappers** referencing that oracle by deployment-artifact name (or 0x-address) with the market's tenor.
3. Wire the wrapper addresses into a market via `CreateMarketParams.riskPremiumOracle` for `BUY_FIXED` (the up wrapper) and `BUY_FLOATING` (the lo wrapper).

### Running the encrypted-PK runner

The repo's `pnpm run deploy <task-name>` invokes [`scripts/runHardhatDeployWithPK.ts`](../scripts/runHardhatDeployWithPK.ts), which prompts for a password to decrypt `DEPLOYER_PRIVATE_KEY_ENCRYPTED` from `.env` and exports `__RUNTIME_DEPLOYER_PRIVATE_KEY` for the spawned hardhat process.

> **Use `pnpm run deploy …`, not `pnpm deploy …`.** The bare `pnpm deploy` hits pnpm's built-in workspace-deploy command and your script args get hijacked.

### Worked example: Aave V3 USDC Variable Borrow

```bash
# from packages/hardhat
pnpm run deploy deploy-risk-rate-oracle --network base \
  --name aave_v3_usdc_borrow \
  --description "Aave V3 USDC Variable Borrow Risk Premium" \
  --signers 0x75e6754903125d606A544ee30b010b60f5a0Da35 \
  --required-signatures 1

pnpm run deploy deploy-risk-premium-wrappers --network base \
  --oracle RiskRateOracle_aave_v3_usdc_borrow \
  --market-suffix aave_v3_usdc_borrow_30d \
  --tenor-days 30 \
  --owner deployer
```

Defaults applied: `tenorBuckets=[1,30,60,90,180,365]d`, `maxAge=24h`, `minUpdateInterval=10m`, `maxRateChange=20%`, bounds `[50bp,100%]`, absolute bounds `[0,1000%]`, pausable.

Resulting deployments (Base, chain `8453`):

| Artifact | Address |
| --- | --- |
| `RiskRateOracle_aave_v3_usdc_borrow` | `0x345Bb29e5031e3097459102b32c458a865cD6B20` |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up` (BUY_FIXED) | `0xf950E551B489e6187ff07520FDfe796E72383D1d` |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo` (BUY_FLOATING) | `0xaC3b8c8E2D32311B8A6C6Ba2d95C17Eb95f1E81A` |

The KMS signer `0x75e6754903125d606A544ee30b010b60f5a0Da35` is the same one used by the Victory pricing lambda — derived from `KMS_ORACLE_SIGNER_KEY_ID`. Reuse it across new oracles unless you have a reason to rotate.

### Owner / governance

`--owner deployer` is an explicit opt-in literal that resolves to the deployer EOA and prints a warning. Use it for early launches and follow up with `transferOwnership` to the governance multisig **before** users see the market. For a fresh launch where governance is already known, pass `--owner 0x<MULTISIG>` directly (or set `WRAPPER_OWNER_ADDRESS`).

The wrapper owner controls:
- Timelocked downstream pointer updates (3 days)
- Instant emergency cutoff (`engageEmergencyCutoff`) which forces every read to `isValid=false`
- One-way upgradability renouncement (3 days, irreversible)

### Recovering from partial failure

`deploy-risk-premium-wrappers` deploys two contracts in sequence. If the second one fails on a transient error (e.g. `NONCE_EXPIRED`), simply rerun the same command — `hardhat-deploy`'s `deploy()` is idempotent and the task logs `(skip — already at 0x…)` for any wrapper that's already on chain.

The same applies to `deploy-risk-rate-oracle`: rerunning with the same `--name` is a no-op if the artifact already exists.

### After deploying: everything that must learn the new addresses

Task deploys update only `deployments/<network>/`. Nothing else picks the addresses up on its own, so work through this list for every new `RiskRateOracle` or wrapper pair:

1. **Before deploying**, run `npx hardhat compile`. The tasks deploy whatever is in `artifacts/` and never compile.
2. **Verify on Etherscan / Basescan** right away (`npx hardhat verify --constructor-args <file>`). A bytecode mismatch means the artifacts were stale.
3. **Victory lambda**: a new `RiskRateOracle` needs its `riskPremiumContract` in the entry in both `deploy/schedules.prod.json` and `schedules.dev.json` (`tenors` in days must equal the oracle's `tenorBuckets` in seconds / 86400, e.g. `[1]` for `[86400]`), plus `python3 -m schedules validate …`, the enabled-label list in `tests/test_schedules.py` (no CI runs it), and a `deploy.sh` run. Wrappers alone need nothing here.
4. **Indexer** (`packages/indexer`): nothing by hand. Once the market row is in `prodMarkets.config.ts` (step 6), run `pnpm indexer:watchlist`: it watches the row's oracles and the oracles behind its wrappers from their deploy blocks, before the market exists. CI fails until you do.
5. **Frontend**: regenerate `packages/nextjs/contracts/deployedContracts.ts` (`scripts/generateTsAbis.ts` only runs on the stock `deploy` task, so run it by hand: a throwaway script under `scripts/` with `declare const hre: any;` that calls its default export, via `npx hardhat run <script> --network <net>`). Diff the name→address map, not the line count.
6. **Market row** in [`prodMarkets.config.ts`](./prodMarkets.config.ts), then `pnpm indexer:watchlist` (step 4). `create-markets` skips the row (E605) until the oracle's first post lands.
7. **After `create-markets`**, record the live block, tx and pair ids above the row, and add both ids to `packages/nextjs/market_whitelist.ts`. Prod builds fail closed, so a market missing from that list is hidden. Then run `pnpm indexer:watchlist` again so the market's own alerts fire (CI fails until you do). Decide explicitly whether the pair also goes in `packages/nextjs/utils/marketSupplyPause.ts`.

### Rotating an oracle's signer set

- **1-of-N policies (all current deployments):** `queueAddSigner` the new key, activate, then `queueRemoveSigner` the old one. Each key alone satisfies both the old and the target policy, so the intermediate state grants nothing extra.
- **Threshold ≥ 2:** don't rotate in place. The add-then-remove path holds a mixed quorum (e.g. 2-of-3 accepting the outgoing and incoming keys without the continuing signer) for a full timelock, and the threshold can't be raised in advance because `queueRequiredSignatures` checks it against the current signer count. Instead:
  1. Deploy a new `RiskRateOracle` with the complete target signer set and threshold, and work through steps 1–5 of the list above for it (existing markets keep their wrappers, so no market row).
  2. Seed it with a rate the old oracle has already accepted. A fresh oracle's first post isn't bounded by `maxRateChange`.
  3. Queue the downstream repoint on every wrapper fronting the old oracle (up/lo × each tenor) and activate them all in one transaction, so no two wrappers read different policies.
  4. Keep posting to both oracles until activation.

---

## Adding a new market against an existing `RiskRateOracle`

If a new market launches against an oracle that's already deployed, skip step 1. From the example above, launching a 90d Aave V3 USDC borrow market would just need:

```bash
pnpm run deploy deploy-risk-premium-wrappers --network base \
  --oracle RiskRateOracle_aave_v3_usdc_borrow \
  --market-suffix aave_v3_usdc_borrow_90d \
  --tenor-days 90 \
  --owner 0x<MULTISIG>
```

The 90d wrapper reads through the existing oracle. No oracle redeploy is needed as long as 90d is within the oracle's `tenorBuckets` bounds (or close enough that linear interpolation gives sensible rates). Add a brand-new bucket only when the new market's tenor is genuinely outside the existing curve — that's a 3-day timelocked `setTenorBuckets()` call, not a redeploy.

---

## Index-TWAR base rate (ring buffer, archive-seeded)

`deploy-index-base-rate` deploys one or many oracle stacks on a launch chain. Each stack is:

- **Source adapter** — one of `cumulativeIndex/Cumulative*.sol` (Aave/Compound/Morpho, borrow/supply). Used directly by markets as their `referenceRateOracle`.
- **Optional minimum adapter** — `AaveBaseBorrowRateMinimum_<id>` (Aave borrow only today)
- **Oracle** — `IndexBaseRateV1_<id>` ([`oracles/BaseRateAverageIndex/IndexBaseRateV1.sol`](../contracts/oracles/BaseRateAverageIndex/IndexBaseRateV1.sol)) — reads the source + (optional) minimum and produces the TWAR base rate
- **Raw twin** — `RawIndexBaseRateV1_<id>`, a shared-ring view over the oracle that reports the un-bumped (`isCompoundedTenorQuote() == false`) rate for the BUY_FLOATING side. Holds no ring of its own; only the parent is poked.
- **Wrappers** — `UpgradableTenorRateOracle_<id>` in front of the oracle (markets' `baseSwapRateOracle`) and `UpgradableTenorRateOracle_<id>_raw` in front of the raw twin (markets' `floatingBaseSwapRateOracle`). Each wrapper freezes its downstream's quote shape and `baseRateRing()` at construction, which is what `createMarket`'s E613/E614/E615 gates check. Owner-gated downstream-pointer updates let governance swap the IndexBaseRateV1 implementation later without rewiring markets.

The oracle core is **protocol-agnostic** — `IndexBaseRateV1` takes any `ICumulativeRateOracle` source and any optional `IBaseRateMinimum` floor adapter.

Two structural fixes vs the prior `AaveIndexBaseRateV1`:

- **No 12h post-deploy dead zone.** Constructor takes a seed `(timestamp, rayIndex)` pair fetched live from the chain's archive RPC at `block.timestamp − twarWindowSec`. Oracle reads `isValid=true` from block 0.
- **No rigid 12h cadence.** Storage is an N=8 ring buffer. Reads use the live source index as the right interpolation anchor and the youngest stored slot ≤ `now − twarWindowSec` as the left anchor. Missed pokes widen the chord (degraded accuracy) but never invalidate the oracle.

### Configured stacks

Configured in [`deployIndexBaseRateV1.ts`](./deployIndexBaseRateV1.ts) under `STACKS[chainId]`. Day-1:

| id | Family | Chains |
|---|---|---|
| `aave_v3_usdc_borrow` | aave-borrow (with R0 minimum) | Mainnet, Base |
| `aave_v3_usdc_borrow_24h`, `aave_v3_usdt_borrow_24h` | aave-borrow, 24h window / 12h spacing, adapters reused from the 12h stacks (`adaptersFrom`) | Mainnet |
| `aave_v3_usdc_supply` | aave-supply | Mainnet, Base |
| `compound_v3_usdc_borrow` | compound-borrow | Mainnet, Base |
| `compound_v3_usdc_supply` | compound-supply | Mainnet, Base |
| `morpho_blue_usdc_cbbtc_borrow` | morpho-borrow | Mainnet, Base |
| `morpho_blue_usdc_cbbtc_supply` | morpho-supply | Mainnet, Base |

Morpho stack ids include the collateral suffix (`_cbbtc_`) so adding sibling markets (ETH, WBTC, LBTC, etc.) is a non-conflicting append. The marketIds come from `MorphoMainnetMarketIds` / `MorphoBaseMarketIds` in [`deploy/dev/04_deploy_pool_rate_oracles.ts`](../deploy/dev/04_deploy_pool_rate_oracles.ts) — to launch a new Morpho market, add another stack entry referencing the appropriate constant.

Morpho stacks also carry `minAssets`/`minShares` exposure floors (audit L-10): the cumulative adapters report `isValid=false` when the raw side totals sit below them, so a fully unwound or dust-level Morpho side fails closed instead of feeding the virtual-offset baseline (or rounding-residue drift) into settlement. Size them per loan token — one whole token unit of assets and `minAssets × 1e6` shares (Morpho `VIRTUAL_SHARES`) is the recommended default. The floors are a dust/epoch gate, not a depth guard: keep monitoring Kairos notional vs. underlying Morpho market depth operationally.

### Archive RPC

The seed is read via `eth_call` at a historical block, so the deploy host must have an archive-capable RPC for the target chain:

| Chain | Env var |
|---|---|
| Ethereum mainnet | `ETH_NODE_URL_MAINNET` |
| Base | `ETH_NODE_URL_BASE` |

### Running

```bash
# from packages/hardhat — deploy all configured stacks
ETH_NODE_URL_BASE=<quicknode-base-url> pnpm run deploy deploy-index-base-rate --network base

# deploy just one
ETH_NODE_URL_BASE=<...> pnpm run deploy deploy-index-base-rate --network base --id aave_v3_usdc_borrow
```

Useful flags:

- `--id <stack-id>` — deploy only this stack (e.g. `aave_v3_usdc_supply`). Omit to deploy all configured stacks on the chain.
- `--no-floor` — deploy Aave-borrow stacks with `minimum = address(0)`. Skips the `AaveBaseBorrowRateMinimum` deploy. No effect on other families (they have no floor by default).
- `--dry-run` — fetches the seed read, prints all resolved params, exits without sending transactions. No prompts.
- `--yes` — non-interactive: skip every "redeploy this contract?" prompt and reuse existing artifacts. For CI/scripted runs.

### Interactive redeploy

If a stack's source, minimum, or oracle artifact is already deployed, the task pauses and asks per-artifact:

```
🔁 IndexBaseRateV1_aave_v3_usdc_borrow is already deployed at 0xabc…
   Do you want to redeploy this contract? [y/N]:
```

Default (Enter or anything other than `y`/`yes`, case-insensitive): **No** — reuse the existing artifact. Affirmative answer deletes the local artifact and deploys a fresh contract. The task warns when an oracle is redeployed — markets pointing at the old address keep reading it.

### Resulting deployment

Per stack, up to six artifacts (five when the family has no minimum adapter):

```
<CumulativeIndex...>_<id>            ← source (= referenceRateOracle for markets)
AaveBaseBorrowRateMinimum_<id>       ← only for aave-borrow
IndexBaseRateV1_<id>                 ← oracle (seeded, ring-buffer TWAR)
RawIndexBaseRateV1_<id>              ← un-bumped shared-ring twin of the oracle
UpgradableTenorRateOracle_<id>       ← fixed-side wrapper (= baseSwapRateOracle)
UpgradableTenorRateOracle_<id>_raw   ← floating-side wrapper (= floatingBaseSwapRateOracle)
```

Wiring:

- Markets reference the **source** directly as `referenceRateOracle` — it's the bare cumulative-index adapter, no upgradability layer. This is a hard policy (audit finding), enforced by `create-markets`: an upgradable wrapper must never sit in a Cumulative market's `referenceRateOracle` slot.
- Markets reference the **wrapper** as `baseSwapRateOracle` and the **`_raw` wrapper** as `floatingBaseSwapRateOracle` — that way governance can swap the `IndexBaseRateV1` implementation later without rewiring markets. Both wrappers must resolve to the same `baseRateRing()` (E615), which they do by construction.
- The wrappers are deployed with the deployer as owner. **Transfer ownership to the governance multisig before launch** via the wrapper's two-step `transferOwnership` / `acceptOwnership` flow.
- The wrapper's `defaultTenorSeconds` is 24h. This only affects callers hitting plain `getRate()`; SwapCore always reads via `getRateByTenor(market.swapTerm)`, so this default has no effect on settlement math.

Each oracle is valid from its deploy block. Keeper poking is still required to keep the ring buffer's left anchor near `now − W`, but missed pokes degrade accuracy gracefully instead of breaking validity.

---

### Retargeting a base-rate ring pair (e.g. moving a market to a 24h TWAR)

`twarWindowSec` / `minSpacingSec` are immutables and `N = 8` is a compile-time constant, so the
window never changes on a deployed ring. The wrapper is the rotation path: deploy a new ring pair
(a compounded `IndexBaseRateV1` + its `RawIndexBaseRateV1` view), then move the market pair's two
wrappers onto it through the 3-day timelock. `UpgradableTenorRateOracle` forwards `baseRateRing()`
live from its downstream and does not gate ring identity at activation, so the shared-ring
invariant (E615, H-02) is checked at market creation against the real topology and kept across a
retarget by moving BOTH sides together:

```bash
# from packages/hardhat — 0. task deploys read artifacts/ as-is
npx hardhat compile

# 1. deploy the new ring pair as its own stack (own id, window, spacing). No markets point at its
#    wrappers; only its IndexBaseRateV1_<id> and RawIndexBaseRateV1_<id> are used below.
ETH_NODE_URL_MAINNET=<...> pnpm run deploy deploy-index-base-rate --network mainnet --id <new_id>

# 2. queue both wrappers of the LIVE pair onto the new ring pair, in one run (the task refuses a
#    mixed-ring list and warns on a lone wrapper)
pnpm run deploy repoint-wrapper-downstream --network mainnet \
  --wrappers UpgradableTenorRateOracle_<live_id>,UpgradableTenorRateOracle_<live_id>_raw \
  --downstream IndexBaseRateV1_<new_id>,RawIndexBaseRateV1_<new_id> \
  --action queue

# 3. the keeper resolves rings from the wrappers each run, so the new ring is poked once it is live;
#    until activation poke IndexBaseRateV1_<new_id> yourself on its spacing so the health probe passes.

# 4. after 3 days, back to back (same --wrappers list): fail both sides closed, swap both, reopen.
#    Never activate one side alone — the pair would read two rings (the H-02 topology).
pnpm run deploy repoint-wrapper-downstream --network mainnet --wrappers <fixed>,<raw> --action engage-cutoff
pnpm run deploy repoint-wrapper-downstream --network mainnet --wrappers <fixed>,<raw> --action activate
pnpm run deploy repoint-wrapper-downstream --network mainnet --wrappers <fixed>,<raw> --action release-cutoff
```

While the cutoff is engaged, base-rate reads fail closed: new swaps, early exits and oracle-priced LP
valuation pause for those blocks; expiry settlement (stored `swap.baseRate`) is unaffected. At
activation the quote steps to the new window's trailing average for every open position's
mark-to-market. `WrapperRingRetarget.t.sol` covers the whole sequence, including the half-retarget
E615 rejection.

Wrappers deployed before this revision (every mainnet base wrapper as of 2026-09-16) freeze the ring
at construction and revert `RingIdentityMismatch` at activation for any new ring; markets on them
cannot be retargeted and must be recreated against wrappers built from the current code.

## Wiring into a market

Drop the deployed wrapper addresses into [`prodMarkets.config.ts`](./prodMarkets.config.ts) as `fixedRiskPremiumOracle` (the up wrapper) and `floatingRiskPremiumOracle` (the lo wrapper), then run `pnpm run deploy create-markets --network base` to create the market on chain.

---

## Market creation fee

`Admin` charges `CREATE_MARKET_FEE_AMOUNT` of `CREATE_MARKET_FEE_TOKEN` on every `createMarket`, delivered to `PROTOCOL_MULTISIG`. Raising or changing it is timelocked (`FEE_RATE_TIMELOCK` = 3 days); disabling is immediate.

```bash
# from packages/hardhat — day 0: queues 100 USDC (canonical USDC for the chain)
TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy set-market-fee --network mainnet --amount 100 --token USDC
# day 3+: same command activates it (the task detects the matching pending fee)
TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy set-market-fee --network mainnet --amount 100 --token USDC
```

Add `--dry-run` to print the intended call. The payer of the fee is `createMarket`'s `msg.sender`, who must `approve` the SwapCore store for the fee amount — `create-markets` does this per row (exactly the live fee) when the allowance is short.
