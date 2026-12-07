# Morpho · Mainnet · cbBTC/USDC — Protocol Specifics

> Everything market-specific about how this Morpho market's rates work and how we get data out of it.

## 1. Addresses & references

> Verified via Morpho GraphQL API + on-chain 2026-07-01. Revisit/re-verify when we write this section in full.

| Role | Value | Notes / verification |
|------|-------|----------------------|
| **Market id (canonical)** | `0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64` | the market we calibrate — see caveat below |
| Morpho Blue (singleton) | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | deployed, 15,623 bytes of code |
| USDC (loan asset) | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `decimals=6` |
| cbBTC (collateral asset) | `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` | API `collateralAsset.symbol=cbBTC` |
| AdaptiveCurveIRM | `0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC` | resolved dynamically via `idToMarketParams().irm` — immutable per market, never hardcode |
| Market oracle | `0xA6D6950c9F177F1De7f7757FB33539e3Ec60182a` | market oracle — **not used by the rate model** |
| Morpho API | `https://blue-api.morpho.org/graphql` | public, unauthenticated |

> **Market parameters:** LLTV **86%**, created **2024-09-04**. This is the dominant cbBTC/USDC market
> by liquidity (~$247M borrow, util ~0.90 at verification).

> ⚠️ **Pin the exact market id.** There are **9** cbBTC/USDC markets on mainnet. Two easy-to-confuse
> decoys share the 86% LLTV: a *second* market created 2025-06-25
> (`0xba3ba077d9c838696b76e29a394ae9f0d1517a372e30fd9a0fc19c516fb4c5a7`, ~$3M borrow) and a
> 91.5%-LLTV market (`0xa891e13072bbe6a7f22f0715e93a7780779cf081d53876f2458d836f11a074f9`, empty).
> The canonical id above is unambiguous by liquidity + creation date. datakit pins it in
> `markets.toml` and resolves + logs the market's params (loan/collateral/irm/lltv) at
> every fetch. Note the id identity `keccak(abi.encode(params)) == marketId` — verified
> at onboarding — holds for *any* real market, decoys included: the protection against
> pinning the wrong market is the pinned id plus the onboarding params check, not the
> keccak itself.

## 2. IRM mechanics

**Architecture.** Morpho Blue is a singleton: every market lives inside one contract,
identified by the keccak of its five immutable parameters. Nothing about a market can be
changed after creation — no governance retuning, no strategy swaps (contrast with Aave's
34 regimes).

**Rate curve.** The AdaptiveCurveIRM prices around a slow-moving anchor:

    err  = (u − u_target)/(1 − u_target)   if u ≥ u_target       u_target = 0.90
         = (u − u_target)/u_target          otherwise             err ∈ [−1, 1]
    rate = rateAtTarget · curve(err)        curve interpolates [1/C, C], C = 4

So the *instantaneous* rate can move up to 4× either way within a block (utilization is
flash-movable), but it is always tethered to `rateAtTarget`.

**The adaptive anchor.** `rateAtTarget` itself drifts toward whatever closes the
utilization error: `d ln(rateAtTarget)/dt = λ · err` with λ = 50/yr — at maximum error it
moves ~14%/day, so shifting the anchor materially requires holding utilization away from
target for days of real capital. This split — fast bounded curve, slow unbounded anchor —
is why the pricing models anchor on `rateAtTarget`, not the spot rate (methodology §1).

**Accrual.** Interest accrues at every interaction:
`interest = totalBorrowAssets · wTaylorCompounded(rate · elapsed)` (a 3-term Taylor of
e^x − 1 — per-second continuous compounding), with the protocol fee minted as supply
shares. The borrow-side share price `(assets + 1)·1e27 / (shares + 1e6)` (virtual offsets
1 and 1e6) is this market's borrow index — the settlement-grade object. Storage only
updates on interactions, so between them the true state must be projected forward; this
replay is reproduced off-chain bit-for-bit (§4).

## 3. IRM parameters

All constants, immutable in the IRM (`ConstantsLib`) — there is no per-market governance
and therefore no regime history to track:

| Param | Value | Meaning |
|---|---|---|
| `u_target` | 0.90 | target utilization (err = 0) |
| `C` (CURVE_STEEPNESS) | 4 | instantaneous rate bounded to `rateAtTarget · [1/4, 4]` |
| `λ` (ADJUSTMENT_SPEED) | 50 /yr | anchor drift speed per unit err |
| `MIN/MAX_RATE_AT_TARGET` | 0.1% / 200% per yr (cc) | hard bounds on the anchor |

Composed with the curve (±C), the instantaneous rate is therefore hard-bounded to
**0.025% – 800%** per yr (cc) — the market's absolute rate envelope, useful as a sanity
bound on any calibrated band.

The only state variable is `rateAtTarget` (per-second WAD, stored as of `lastUpdate`).

## 4. Data: fetch → derive

Canonical datasets are built by datakit (market `morpho_mainnet_cbbtc_usdc` in
[markets.toml](../../../../../markets.toml); usage in
[data/README.md](../../../../../data/README.md)):

- **raw** `market_state_1h` — the UNPROJECTED stored struct exactly as read
  (`totalSupply/BorrowAssets/Shares`, `lastUpdate`, `fee`) plus the IRM's
  `borrowRateView` and `rateAtTarget`, per hourly block.
- **derived** `panel_1h` — the accrual replay projected to each sample instant: live
  totals, `borrowIndexLazy/Live`, utilization, APR/APY, `apyAtTarget`. The replay is a
  versioned derivation (`morpho-accrue-v1`), **verified bit-for-bit against on-chain
  `AccrueInterest` events** — a replay change is a version bump + rebuild, never a refetch.

Source is archive RPC, not the public GraphQL API: exact uint256 precision, and the API
exposes neither the on-chain borrow index nor `rateAtTarget`. Known caveat:
`rateAtTarget` is the stored value as of `lastUpdate`, not projected to the sample
instant (gaps are minutes on this market).
