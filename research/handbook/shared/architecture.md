# Kairos Architecture

> How pricing reaches the chain: the contracts, adapters, and off-chain lambdas, and the data flow
> from raw protocol state to a settled swap. A pointer map — mechanics live in each market's docs;
> deployed truth is the code on `dev`. Inventoried 2026-07-07; re-verify before relying on values.

## 1. On-chain components

- **SwapCore** — the market lifecycle hub: market creation, `buySwap`, settlement,
  liquidation, LP deposits/withdrawals. At buy time it composes the executed rate
  (`baseRate + utilizationFee + riskPremium`) from the oracles below; at settlement it
  reads the reference market's index snapshot.
- **RiskRateOracle** — stores the two-sided tenor-bucketed premiums posted by the pricing
  lambda (`upRate`/`loRate` per tenor). EIP-712 N-of-M signature verification; carries the
  timelocked guardrails inventoried in §6 (max rate change, absolute bounds, staleness
  ceiling, min update interval). Linear interpolation between tenor points, flat beyond.
- **IndexBaseRateV1** — the deployed baseRate oracle: permissionless TWAR over a market's
  cumulative borrow index (8-observation ring buffer, anyone can `poke()`), tenor-bumped
  per read. Zero fitted parameters. (`MorphoBaseRateV1`, in flight, is the Morpho
  counterpart — see that market's methodology.)
- **Cumulative-index wrappers** — adapt each lending protocol's native borrow index
  (Aave RAY index, Morpho share price) to the oracle interface SwapCore settles against.
- **UpgradableSidedPremiumOracle** — one RiskRateOracle serves both sides of a market
  pair; each side reads through its own wrapper pinned to `up` (pay-fixed) or `lo`
  (pay-floating).

## 2. Off-chain components

- **`pricing_oracle_victory`** — the pricing lambda, one run per configured market:
  fetch live protocol state → compute per-tenor two-sided premiums from the market's
  μ table → anomaly checks (IRM parameter drift vs acknowledged baseline, extrapolation
  beyond calibration support) → drift gate → KMS-sign → post to RiskRateOracle. Alerts to
  Slack (anomalies, low signer balance, post failures).
- **Posting policy** — post only when needed: any tenor's premium moved ≥ 5 bps up or
  ≥ 15 bps down since the stored value, or the stored value is older than the 6 h
  heartbeat. Posts are pre-clamped into the oracle's own rate-change/bound guardrails so
  a post never reverts on them.
- **keeper** — settlement hygiene: settles expired swaps in batches (triggered by age or
  by unsettled notional versus pool collateral) and pokes stale reference-rate index
  snapshots so settlement always has a fresh index to read.

## 3. End-to-end data flow

1. Reference market accrues on-chain (borrow index, IRM state).
2. `pricing_oracle_victory` (every 15 min) reads that state, computes premiums, and — if
   the drift gate passes — posts signed `up`/`lo` rates per tenor to RiskRateOracle.
3. IndexBaseRateV1 is poked permissionlessly; its ring buffer tracks the borrow index.
4. A taker calls `buySwap`: SwapCore reads baseRate (tenor-bumped) + utilization fee
   (its own capacity curve) + the side's risk premium, locks collateral, records the swap.
5. Over the tenor, keeper maintains index snapshots; baseRate marks the LP share price.
6. At expiry, keeper (or anyone) settles: floating leg = notional × (index ratio − 1)
   read from the snapshot — no model in the settlement path.

## 4. On-chain vs off-chain split

What must be manipulation-resistant is computed **on-chain from raw indices with zero
fitted parameters** (baseRate); what needs a calibrated model is computed **off-chain**
(risk premiums from the μ table) and enters the chain only through a signed, guardrailed,
rate-limited oracle post. The seam is deliberate: an attacker who compromises the lambda
still can't move rates past the oracle's timelocked bounds, and the baseRate that marks
the LP book never depends on off-chain computation at all. The lambda↔chain agreement
invariant (the off-chain engine's quotes reproduce what the deployed contracts compute)
is layer 1 of evaluation (overview §4).

## 5. Deployment & operations

- Lambda on EventBridge, **every 15 minutes**; deploy-time guard refuses if the oracle's
  `minUpdateIntervalSec` > 600 s (leaves jitter margin under the schedule).
- Signing: currently 1-of-1 via AWS KMS (the oracle verifies N-of-M; the set is
  configured per deploy).
- Networks: contracts live on Base (active market) with mainnet configured but inactive;
  the lambda reads each market's reference state from its home chain and can post to a
  different chain (`POST_NETWORK`) — the Base-first, migrate-to-mainnet path.
- Monitoring: Slack alerting from the lambda (anomaly, balance, failure) plus posting-gap
  visibility via the heartbeat.

## 6. Controls inventory

<!-- Inventoried from the codebase 2026-07-04; deployed truth is the contracts on the main
     branch — re-verify there before relying on this list. -->

- **Brakes, immediate:** per-market termination (halts *new* swaps, existing ones settle);
  oracle pause (rate reads turn invalid, so nothing new can price). Both single-transaction,
  no timelock.
- **Manipulation dampeners, deployed:** max rate change per oracle post, absolute rate
  bounds, staleness ceiling, minimum update interval, N-of-M signing — all timelocked
  against silent retuning.
- **Flow friction:** early exit gated per market (`earlyExitAllowed` flag — current deploys
  enable it with a punitive 50% fee), a kinked utilization fee curve on entries, an LP
  profit-vest window on withdrawals.
- **Posting policy:** heartbeat plus drift-threshold posting from the pricing engine, with
  divergence and extrapolation alerting.

**What does not exist:** per-swap notional caps, open-interest caps, per-address position
limits, LP deposit ceilings, or a global pause. Capacity is controlled through the pool: a
swap cannot exceed what LP collateral can back, and the LP whitelist controls whose capital
enters — so pool size is the de facto exposure limit. Whether to add explicit on-chain caps
is an open protocol decision (see each market's decisions.md).
