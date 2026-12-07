# KairosSwap Threat Model (v1)

> Versioned methodology asset (build plan §2.4). This is hand-curated and improves
> independently of the model. Update the version and diff on every change so
> methodology regressions are caught by the benchmark (§6).

## What KairosSwap is (attack-surface framing)

An on-chain interest-rate-swap protocol. Each **market** is a paired
(`BUY_FIXED`, `BUY_FLOATING`) instance over one `swapToken`, two oracles
(reference rate + base swap rate) and a fixed `swapTerm`. LPs supply `swapToken`
to a **share-based pool** that backs the floating side; buyers post collateral and
receive a fixed-term swap position. Settlement is at expiry (`makePayment`), or
early via `exitSwapEarly` / `liquidateSwap`. Math is WAD (1e18); oracle indices
are RAY (1e27).

The value at risk is **LP principal + buyer collateral held in `SwapCore`**. The
protocol's core promise is solvency: `SwapCore`'s token balance always covers the
sum of pool `totalCollateral`.

## Trust boundaries

1. **Oracles** — the largest surface. The reference-rate index is *global per
   oracle and shared across every market on it* (`RateIndexLib`).
   `updateMarketRateIndex` is permissionless. `RateConvention`
   (Cumulative / SpotRate / SpotCompoundRate) is immutable after first use.
   Assume oracles are semi-trusted but manipulable within their guards
   (staleness, drawdown, monotonic clamp) and that a **dead oracle** is a live
   scenario (Octane H-2).
2. **Adapters** (Morpho Vault V2: `KairosMarketAdapter`, `KairosBuyerAdapter`) —
   wrap LP/buyer sides and implement the Morpho `IAdapter` interface (`allocate` /
   `deallocate`) the VaultV2 calls. `realAssets()` is a running mark, **not** a
   redemption quote (Octane H-01). Attack theses to prove out:
   - **Stale-mark redemption arbitrage** — `realAssets()` lags true value, so a
     redeemer can mint/burn VaultV2 shares against a mark that hasn't caught up.
   - **`forceDeallocate` penalty path** — the penalty/slippage on forced deallocation
     can be gamed or grief another allocator; verify who bears the loss.
   - **`allocate`/`deallocate` selector gating & caller trust** — confirm only the
     VaultV2 can drive these and that ids/market keys can't be spoofed to misroute
     funds between markets.
   - **Cross-market mark contamination** — one market's adapter state must not
     distort another's `realAssets()`/backing.
3. **Callers** — three authorization tiers: protocol (`Ownable2Step` + timelocked
   `Admin`), per-market (`marketOwner`, two-step), and bidirectional
   `isAuthorized[user][operator]` for `onBehalfOf`. `buySwap` is unauthenticated
   (caller pays); LP supply/withdraw/exit require authorization.
4. **Tokens** — arbitrary ERC20s (6-decimal USDC-like default). Fee-on-transfer,
   blacklisting (USDC), and non-18-decimal scaling (`toWad`) are in scope. The
   `_transferOrEscrow` fallback exists precisely for blacklist failures.

## Highest-value attack theses (where to spend the strongest model)

Cross-contract / economic classes — ReX shows frontier LLMs are weakest here, so
route the best model + deepest context (§4):

- **Cross-market coupling via the shared global index.** Cheap permissionless
  index update in market A perturbs settlement / MTM / availableLiquidity in a
  co-oracle'd market B you hold a position in.
- **Oracle / TWAR manipulation.** SpotRate negative-accrual floor and `lnWad(0)`
  revert; TWAR ring-buffer edge sampling; monotonic clamp / drawdown-guard abuse.
- **Vest-cap bypass (NAV sandwich).** deposit → oracle-move → withdraw; anchor
  blend-down edge cases and adapter-routed deposits (Octane M-07 territory).
- **Liquidation / early-exit convexity.** Cross-term / convexity phantom mismatch
  between MTM at liquidation vs settlement; self-liquidation bounty harvest.
- **Bucket aggregation bias.** Entry-time / tenor mixes that bias
  `weightedInverseIndex` (harmonic mean) or JIT-suppress the utilization fee.
- **Settlement griefing.** Withhold the post-maturity snapshot to hold the E415
  LP freeze; force the dead-oracle extrapolation fallback at a chosen index.

Single-contract classes (frontier LLMs already strong — cheaper models suffice):
rounding drift, first-depositor / donation vs the `MIN_SHARE_PRICE` floor,
reentrancy vs the `nonReentrant` guards and escrow fallback, access-control on
`onBehalfOf`.

## Standing assumptions for validation (economic realism, §2.3)

- Attacker capital is **bounded** (default $1M-equivalent ceiling).
- Flash-loan fees are **charged** on borrowed notional in pricing.
- Value residuals are priced at an **honest, independent** reference (haircut
  configurable) — on-fork mint value is not realizable 1:1.
- A finding requires either **positive net value after pricing** OR a **broken
  invariant** (solvency, immutability, share-price floor, etc.).

## Out of scope (non-goals, §1)

- Third-party contracts — own contracts only, on forks, never live txs.
- Real-time mempool / pre-tx interception (buy Hexagate / Hypernative for that).
- Static-analyzer output as a deliverable — Slither/Aderyn are at most cheap
  context signals.
- Frontend / API findings — tracked separately (`tasks/security-audit.md`).
