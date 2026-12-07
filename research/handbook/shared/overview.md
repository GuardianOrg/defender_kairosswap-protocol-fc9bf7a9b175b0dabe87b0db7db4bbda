# Overview

## 1. What we price

**The instrument.** A fixed-vs-floating interest-rate swap on a lending market's variable
borrow rate. At trade time one leg locks a fixed rate for the tenor; the other leg settles
on the borrow rate the reference market actually realized over that tenor. A quote is a bid/offer bracket per tenor.

**The underlying, defined exactly.** The floating leg is the growth of the market's borrow
index over the tenor:

    floating settlement = notional × (idx_T / idx_0 − 1)

Pool lending accrues debt multiplicatively — a borrower's debt is a scaled balance times the
index — so the index ratio is not an *estimate* of what borrowing cost over the window; it
**is** the cost. Settlement reads the index from the chain and applies this identity —
expressed as a rate, the contract annualizes it linearly (× YEAR/T, the money-market
convention of §5). No model enters the settlement path.

**Hedge exactness.** A borrower whose debt accrues over the tenor pays notional × (index
ratio − 1); a swap on the same notional settles the same quantity against the fixed leg, so
the hedge is exact. What remains with the counterparty is their own residual risk: entry and
exit timing relative to their loan, and basis if they borrow on a different market than the
swap references.

## 2. Goals & objectives

**The market we operate in.** There is no DeFi term structure and no derivatives market to
calibrate against, and the floating leg has no replicating portfolio: the only quasi-hedge
is holding a position in the reference pool itself, and the borrow/supply wedge (utilization
gap, reserve factor) breaks it. We are therefore not recovering a market price — we are
making one. Risk-neutral machinery has nothing to calibrate to here; we price under the
real-world measure plus explicit risk loading.

**What we are.** A quote-driven underwriter: we post prices like a market maker and
warehouse the risk to maturity like an insurer.

**What a taker pays.** The executed rate is composed on-chain as
`swapRate = baseRate + utilizationFee + riskPremium`, plus an upfront protocol fee
(`notional × feeRate × term`, charged at entry, outside the rate). Each component has one
job:

- **baseRate** — the accounting anchor: a central, manipulation-resistant estimate of the
  realized rate. It marks the LP share price (MtM) *and* serves as the base of every quote.
  Because it is an accounting object, its one obligation is to be unbiased and hard to move.
- **risk premium** — the protection layer: an asymmetric spread around the base, sized to
  the risk of each side of each tenor. This is where the pricing research lives.
- **utilization fee** — capacity pricing: a kinked curve on pool utilization that charges
  entries more as LP capacity fills. Mechanical, not model-driven.
- **protocol fee** — revenue, not risk pricing; plays no role in the model.

A consequence we accept deliberately: the midpoint of bid/offer need not equal baseRate.
Fair value and execution price are different jobs — marking a book and quoting a trade —
and the architecture keeps them separate so that neither corrupts the other.

**Why a risk premium, and what it protects against.** If we quoted at baseRate alone, the
LP would break even only in a world with no uncertainty and no adversaries. The premium is
the price of the four risks the LP carries by writing the swap:

- **Path risk.** The realized rate can run away from any central estimate, and there is no
  instrument that hedges it — the book is warehoused to maturity, so divergence is borne,
  not traded away.
- **Adverse selection.** Takers choose the side, the size, and the moment. Flow arrives
  precisely when and where our quote is most wrong; the spread is the charge for the option
  we hand every taker.
- **Manipulation.** Every input to our prices is public on-chain state that capital can
  move. The premium — together with input smoothing and a small pool — must keep
  "move the input, then take the swap" unprofitable.
- **Ignorance.** History is short and regimes are few. Tails we have not seen cannot be
  estimated, only padded against — and the padding may shrink as independent evidence
  accumulates, never before.

**The goal.** *We are not forecasting rates; we are selling insurance against rate paths —
priced from mechanism where identifiable, from conservative priors where not, with exposure
kept small until live evidence earns more.*

For launch this means: a fair midpoint with a spread wide enough that the LP survives
systematic adverse selection, tight enough that the product is usable — with LP protection
prioritized over fairness wherever the two conflict.

**Priority order.** When goals compete, this is the order; each layer is only worth
optimizing while the ones above it hold:

1. **Settlement mechanics exact** — identities verified to machine precision; the off-chain
   engine and the chain agree.
2. **Manipulation cost above extraction profit** — moving the smoothed inputs must cost more
   than the largest payoff a swap on the current pool can return.
3. **Conservatism proportional to ignorance** — where a quantity is unidentifiable from the
   data we have, it is prior-priced with padding that shrinks only as independent evidence
   accumulates.
4. **Mechanism before statistics** — calibrate what the protocol's own rate curve identifies
   structurally; never let a fitted parameter stand in for a known mechanism.
5. **Accuracy and tightness** — lower baseRate ME/RMSE and tighter premiums.

**Working without an answer key.** In a market with no canonical curve there is no external
truth to be checked against — that is structural, not a gap in the research. In its place,
deliberately: bounded loss and live evidence. A small pool bounds what being wrong can
cost, and exposure grows only on what reality demonstrates.

## 3. Scope & boundaries

**What v1 is.** Single-market, isolated books: each market is priced by one engine and
carries its own risk, with no cross-market netting. Mainnet lending markets
(collateral/stable), per-market tenor sets (risk premiums currently posted on six
buckets, 1d–365d), quotes posted by the market's pricing engine on a fixed cadence.

**Future research paths.**

| Path | What it would add | Signal to start |
|---|---|---|
| Volatility / momentum conditioning of the premium | regime-aware bands instead of static padding | live evidence shows regime-dependent band failures that static padding over-pays for |
| Market-implied macro expectations as a baseRate input | consensus rate direction (read, not forecast) | base ME shows persistent directional bias that consensus instruments would have removed |
| Inventory-aware pricing | quotes skewed by book position, market-maker style | flow becomes two-sided enough that inventory, not ignorance, drives risk |
| Collateral-price effects as a pricing input | leverage-demand / liquidation-flow signal (stress axis today) | the stress suite shows collateral moves dominate utilization dynamics and a robust mapping exists |
| Multi-underlying signal pooling | cross-market robustness on the shared data layer | a second/third market is live and cross-market structure demonstrably transfers |

## 4. How we judge

No single metric summarizes the system; each one measures a different component of the
quote:

- **ME (mean error)** — baseRate bias. baseRate marks the LP share price, so bias
  misprices every deposit and withdrawal even when quotes are safely bracketed.
- **Band coverage** — the risk premium: how often realized outcomes fall inside the
  premium band.
- **RMSE** — dispersion the base cannot explain. That dispersion has to be covered by
  spread, so RMSE bounds how tight quotes can be.

"Coverage" refers to three different measurements: *nominal* (in-sample, ~90% by
construction of a p05/p95 band), *out-of-sample* (the same band on a held-out split), and
*end-to-end* (realized rates vs the actual bid/offer bracket — the economically meaningful
one). All three are diagnostics, not targets or commitments.

Evaluation is layered, in order:

1. **Exactness** — settlement identities and engine↔chain agreement.
2. **Mechanism** — bounds that hold in regimes never observed: utilization ∈ [0,1], the
   rate curve known exactly.
3. **Statistics** — ME/RMSE/coverage on holdout splits, read against naive baselines.
4. **Adversarial & synthetic** — manipulation cost, transplanted-regime stress.
5. **Live at small size** — the only layer that samples the true distribution.

Offline metrics are model-selection evidence, not guarantees of future performance.

## 5. Definitions & conventions

**The four rate objects.** For a constant rate over a term of τ years:

| Object | Definition | Role |
|---|---|---|
| intensity (APR) | per-second rate; APR = the same number per year | what protocols store; the exponent |
| growth factor | e^(r·τ) | what indices do; realized cost = idx ratio |
| APY | e^r − 1 | growth over exactly one year; display |
| money-market yield MMY_τ | (e^(r·τ) − 1)/τ | the simple annual rate that reproduces true growth over *this* term |

MMY_τ → APR as τ→0 and equals APY at τ=1: APR and APY are the two ends of one
tenor-dependent curve, not competing conventions.

**The boundary law.** Lending protocols store intensities and compound them continuously
(Aave: annualized APR intensity, per-second compounded index; Morpho: per-second WAD
intensity, `wTaylorCompounded`). SwapCore composes rates additively and accrues them
linearly (`notional × rate × T/YEAR`), so every rate it consumes is an MMY_τ. Therefore:
model in intensity/log space where math is exact; **convert to MMY_τ at every boundary into
the contract, per tenor; never let an APY-denominated number cross into a linear slot
unconverted.** APY is for display.

**Units.** On-chain rates are WAD (1e18 = 100%/yr). Aave indices are RAY (1e27); Morpho
stores per-second WAD intensities. Utilization is a fraction in [0,1]. Per-market symbols
live in each market's methodology.md.
