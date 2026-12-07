# One-click basis carry: proposal (2026-11-05)

Vince: "i need your proposal on the simplest carry trade to do a one click basis trade, bonus if fixed on both sides".
Earlier: "We will also be improving the carry page to have one click trades (similar to the Aave page)."

## The answer

**Fund an Ethena position with Kairos Borrow Fixed.** Ethena's sUSDe is the BTC/ETH basis trade (long spot, short
perp) in a token, so buying it from the wallet is the basis trade with no perp to manage.

- **Simplest:** Borrow fixed → **sUSDe**. The borrow cost is fixed and the yield floats with funding.
- **Fixed on both sides:** Borrow fixed → **PT-sUSDe** on Pendle. A PT redeems 1:1 at its maturity, so it locks
  Ethena's yield until then. With Kairos fixing the borrow, the spread is locked for as long as both legs overlap.
- **Build it once, for every PT.** Make one action, "borrow fixed, then buy the PT", keyed on the Pendle market
  address, which each Pendle card on /carry already has in its id. That covers all 12 PT cards on /carry, not just sUSDe.
  A second action, "borrow fixed, then swap into the token", covers sUSDe and the other floating cards.

| Option | Borrow | Yield | One click? |
|---|---|---|---|
| **Borrow fixed → PT-sUSDe** (recommended) | Fixed (Kairos, 30/60/90 days) | Fixed to the PT's maturity | Yes: two Kairos-side steps, then a batch (below) |
| Borrow fixed → sUSDe | Fixed | Floating (funding) | Yes, the same way |
| Hyperliquid spot + short perp, funding fixed on Kairos's Base funding book | Fixed | Fixed for 1 day, rolled daily | No: Ethereum, a bridge, Hyperliquid and Base. The book's launch cap is 10k USDC in total |
| Pendle Boros (Arbitrum) fixing the perp's funding | Fixed | Fixed | No: four venues |
| Looping PT-sUSDe as Aave collateral | Fixed | Fixed, levered | No: needs a flash-loan contract and E-mode, which Borrow Fixed blocks |

## How the click works, in shipping order

1. **No new contract (days).** The carry card's button opens the Borrow Fixed sheet, as it does today, preset to the
   card.
   - Once the loan opens, the sheet's next button is **"Buy PT-sUSDe with $9,870"**. It spends the exact amount the loan
     paid out (`loanOut`, read from the `FixedRateLoanOpened` receipt) through Pendle's router.
   - The Pendle calldata comes from a server route, because the app's content security policy blocks Pendle's API from
     the browser. The route checks it before returning it: the router address, receiver = the user, the coin, and an
     amount ≤ `loanOut`.
   - **Prompts on a normal wallet:** 1–2 signatures for the loan, then approve and buy. USDT needs an allowance reset
     first, which the SDK already handles.
   - A 1-of-1 Safe gets it all in one batch today: two calls appended to the `txs` array in
     `utils/fixedRateLoan/open.ts`.
2. **One confirmation on smart wallets (a dependency bump).** MetaMask's batching (EIP-7702) and Coinbase/Base smart
   wallets can take the five calls in one prompt:
   - approve delegation, approve collateral, open the loan, approve Pendle, buy the PT, sent with `atomicRequired`.
   - The repo's wagmi 2.14 / viem 2.23 only have the draft, experimental version, so this needs an upgrade (about
     wagmi 2.15+ / viem 2.29+; check the changelogs). Wallets without batching fall back to step 1.
3. **One transaction on any wallet (a new contract and an audit).** An `AaveFixedCarryRouter` would do the borrow, the
   swap and the PT buy in one transaction, with an unwind.
   - The deployed router can't be extended: it is immutable, and an arbitrary call would expose the delegations users
     leave on it.
   - Build it only if steps 1 and 2 leave too many users on two clicks.

## What the card shows

> Borrow USDT fixed for 60 days at 5.0% → PT-sUSDe fixed at 5.6% to 28 Jan → **+0.6% a year, fixed for 60 of 84 days**
> *(illustrative numbers; the card prices live)*

- **Net carry** = the PT's yield − Kairos's all-in fixed rate and fee. It is priced on the actual buy: Pendle's quoted
  amount out and price impact, not its mid rate. Gas is included, so small sizes show their real return.
- **"Fixed both sides"** only when the Kairos term ends on or before the PT's maturity. The card shows the overlap
  ("fixed for 60 of 84 days"). After the term the loan floats, or the PT is sold.
- **The term defaults** to the longest Kairos term that ends before the PT matures.
- **One button:** "Open carry".

## Today, honestly

- **No sUSDe PT on Ethereum fits a Kairos term yet.**
  - PT-sUSDe-26NOV2026 has 21 days left, and the shortest term in practice is 30 days.
  - The next Ethereum maturity is unconfirmed. Pendle's live list was blocked here, and a January 2027 one exists on
    Plasma.
  - Other USD PTs on /carry may fit. The card would pick the best one whose maturity covers a term.
  - Until one fits, the action offers floating sUSDe (row 2) or nothing, and says so.
- **The carry is thin right now.**
  - sUSDe is about 5.1%. The PT priced about 4.7% in August; today's figure is unknown.
  - Aave USDC borrowing is normally about 4.4–4.9%. Its 11–13% readings are one wallet's nightly withdrawals.
  - USDT runs about 4.5–7.7% since its rate kink was lowered on 21 Oct.
  - Kairos's premium and fee come on top.
  - /carry prices all of this live and hides negative carry, so expect few profitable cards until rates move.
- **The PT pool is small:** about $3.4M of liquidity in August. Size the slippage check and show the price impact.

## Risks the card has to disclose

- **USDe vs USDC/USDT.** The yield is fixed in USDe and the debt is in USDC or USDT, so a USDe depeg hits the position.
  Leaving a PT means a DEX swap, or an unstake: Ethena's cooldown is dynamic, 1 day as of October and up to 7.
- **It's long ETH or BTC.** Borrow Fixed takes ETH, wstETH, WBTC or cbBTC as collateral, and the PT sits in the wallet.
  A drawdown can force a PT sale before maturity.
- **Kairos's fix holds inside its protection band.**
  - Leaving the swap early forfeits any gain on it: 30/60/90-day markets cap early-exit gains (`capEarlyExitGain`,
    `earlyExitFee` 0.25).
  - The Aave loan doesn't close itself at the end of the term.
- **No unwind button yet.** The PT redeems to sUSDe, which has to be swapped back, the loan repaid and the collateral
  withdrawn. The portfolio doesn't show PTs.
- **Ethena is off-limits in some places.** Its terms exclude some jurisdictions, including the US. Minting directly
  needs KYC, so the route is DEX-only. Get a legal read, and possibly geo-gating, before Kairos Labs, Inc. ships a
  one-click into it.

## Questions for Vince

1. **Which to ship first:** the generic "borrow fixed → buy any PT" (recommended), or sUSDe alone?
2. **Step 2's dependency bump** (wagmi/viem) now, or step 1 first?
3. **Should the funding coin follow the best rate** (USDC or USDT) rather than /carry's fixed USDT default?
4. **Should a Kairos funding book with longer series** (7 or 30 days, like the new 7-day lending books) be on the
   roadmap? That is what would let Hyperliquid basis traders fix funding on Kairos. It can't be one click.

## Sources

- **Code:**
  - `AaveFixedRateLoanRouter.sol:170-210`: one transaction, no arbitrary call.
  - `utils/carryTrades.ts:210-270`: Pendle cards and `effectiveCarryPct`.
  - `hooks/useCarryOpportunities.ts:128-143`.
  - `utils/fixedRateLoan/open.ts:282-356`: the Safe batch.
  - `deploy/rateorderbook/02_deploy_funding_rate_order_book.ts`: the funding book's 24h series, 10k minimum order and
    10k cap.
- **External** (searched 2026-11-05; Pendle's API, app.aave.com and Ethena's docs were blocked from this sandbox):
  - [PT-sUSDe-26NOV2026](https://governance.aave.com/t/direct-to-aip-onboard-pt-susde-26nov2026-to-aave-v4-plus-hub/25497):
    4.72% implied and $3.4M liquidity, as of Aug 2026.
  - [PT-sUSDe-28JAN2027 on Plasma](https://governance.aave.com/t/direct-to-aip-onboard-pt-susde-28jan2027-to-aave-v3-plasma-instance/25902).
  - [sUSDe APY](https://aavescan.com/rates/ethena-susde).
  - [The midnight USDC spikes](https://cryptoslate.com/aaves-midnight-usdc-withdrawals-briefly-left-lenders-with-little-spare-cash/).
  - [The USDT kink change](https://cryptobriefing.com/aave-raises-usdt-borrowing-costs-kink/).
  - [The dynamic cooldown](https://gov.ethenafoundation.com/t/ethena-s-march-and-april-2026-governance-update/791).
  - [Pendle's router functions](https://docs.pendle.finance/pendle-v2/Developers/Contracts/PendleRouter/ApiReference/PtFunctions).
