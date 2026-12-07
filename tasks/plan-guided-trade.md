# Plan: `/trade`, a guided rate trade for newcomers (2026-10-10)

> The route moved to `/get-started` and the UI was redesigned (`tasks/plan-get-started.md`). Paths below that name `app/trade/` or `/trade` are historical.

Branch `feat/simple-trade` off `dev` (570b70e). Request: "build a similar interface for buying Kairos rate swaps … make swap trading understandable and easy for the newcomer", pointing at a Dream (crypto options app) demo video on X.

**The video could not be viewed.** The sandbox's egress policy blocks x.com, video.twimg.com, the app stores, YouTube and the archive mirrors, so no frames were pulled. The flow below follows Dream's *publicly described* approach (pick an asset, a direction, a timeframe and an amount; the trade framed as "what you are paying, what needs to happen, what you could lose"), Kairos's own contract mechanics and the house newcomer patterns (`/borrow`, `/predict`, `/learn`). Align it with the video once frames can be shared.

**How this spec was made:** six read-only research slices (mechanics, OrderWidget, existing surfaces, Aurora design system, runtime, external UX research), three competing designs (mobile wizard, `/borrow`-style progressive page, outcome-first), three judges (newcomer clarity, correctness and house rules, build risk), then a synthesis that applied every judge must-fix.

**Done before this spec:** `65c6c2e` moved OrderWidget's order pipeline verbatim into `hooks/useSwapOrder.ts`, so `/trade` shares the one buy path. An adversarial review found no behaviour change for OrderWidget. A mock-chain harness rendered the market ticket's numbers before and after, and they were identical in notional and spend modes, with and without a protocol fee and risk premium.

---

# /trade: guided rate trade, final spec

The wizard design, rebuilt on house primitives, with every judge must-fix applied. Paths are under `packages/nextjs/`.

**Fixture A (used for all copy).** Up, 30 days, 2×; base rate 5.00% (Down 4.95%); pool fee 0.31%; no protocol fee; today's rate 5.12%; 100.00 USDC in.
- Sizing: notional 44,927, collateral 98.04, bounty 1.96, pool backing 92.32.
- Break-even: Up 5.31%, Down 4.64%.
- Up's range: everything is lost at or below about 2.66%; the gain caps at +90.47 from 7.76%.

**Contradictions resolved:** wizard steps on `/borrow` primitives (rate+term merged: 4 steps); side and amount never in the URL; 1-day hidden; neutral direction labels; conservative max gain with its own edge; unlimited approval kept; in-flow success (no shared-component change); opt-in submit callback; previews only on step 2.

## 1. Concept

Four screens, one decision each: rate and term → direction → amount → review. Review uses Dream's framing (*What you put in / What needs to happen / What you could lose / Most you can make*), and "Try a rate" turns any average into "you'd get back X". The user types one number, which is also the most they can lose, and sees both break-evens before choosing a side. Underneath: `useSwapOrder` in total mode plus a pure payoff module.

## 2. Screens

### Shell

**Layout:** one centred `max-w-2xl` column (16px gutter at 375px).
- Below lg: `SectionHeader title="Trade rates" subtitle="See the most you can lose before you sign."` plus the `NetworkBanner` pill.
- Desktop: serif hero "Trade the *rate.*" on step 1 only.

**Progress:** "Step 2 of 4 · Direction" above four thin bars (`aria-current="step"`). **Answer pills** ("USDC · 30 days · Up · 100 USDC") jump to their step; locked while a transaction is pending.

**Card:** `overflow:visible`, with `/borrow`'s `Question` and `Tile` (`role="radio"`, min 72px, ring plus check when selected, no auto-advance).

**`CtaBar`:** sticky at `bottom-[var(--app-bottom-inset)]` at every width. Steps 1–3: **Back** and **Continue**; a disabled Continue names what is missing.

**Footer**
- "Not available to U.S. persons (including U.S.-organised entities) or in other restricted regions. Leveraged positions can be liquidated before expiry." Plus "Use the full order form →" (`/predict`).

### Step 1 `rate`

**"Rate. Which rate do you want to trade?"**
- Helper: "Each is the variable rate borrowers pay on Aave V3, on Ethereum."
- Two-column tiles, each with the Aave logo plus token badge, "USDC", "Aave borrow rate" and "**5.12%** now".
- InfoTip on "now": "Last 15 minutes, as a yearly rate. Your result depends on the average over your term."

**"Term. Over how long?"**
- Three-column tiles: "30 days / ends about Nov 9".
- Badge "No early exit" when `!earlyExitAllowed`.
- Terms under 7 days are hidden unless they are the only ones (Q2).

**Defaults:** the URL, then the draft, then USDC and 30 days (or the shortest term of 7 days or more).

### Step 2 `direction`

**"Direction. Where do you think it will average?"**
- Helper: "Over the next 30 days, until about Nov 9. Only the average over the whole term counts, not where the rate ends."

**Tiles** (two columns)
- **Up ↑**: "Profits if it averages above about **5.31%**".
- **Down ↓**: "Profits if it averages below about **4.64%**".
- Labels are serif `text-base-content`, never mint (Aurora's primary is success's mint).
- Figures: two lifted `useSideQuote`s (priced at 1% of liquidity); skeleton while loading.
- If `oracleInvalid`, the tile is disabled and reads "Paused for now".

**`ZoneStrip`**
- A schematic split 40/20/40: "Down profits" | "Both lose to fees" | "Up profits".
- Profit segments are `bg-success/10`. The boundaries are labelled 4.64% and 5.31%.
- A dashed `text-warning` "Now 5.12%" tick placed by `zoneAt`; an sr-only sentence restates it.

**Readout** (`aria-live`, from `yieldValue`, green only above 0)
- "If it averages today's 5.12%: Up about −7%, Down about −18% of what's put in. Between 4.64% and 5.31% both sides lose to fees."
- Then: "Break-evens are estimates until you enter an amount."

**"How Up and Down work"** opens a `Modal` with `PredictGraphic` and the exported `LearnPredict` `RULES`.

**Default:** none (unless the draft holds a side).

### Step 3 `amount`

**"Amount. How much do you want to put in?"**
- Helper: "This is also the most you can lose."

**Input:** `LocaleNumberInput`, class `input input-lg h-16 w-full metric-value text-[28px]!` (the `!` beats the unlayered 16px `.input` rule below lg), token suffix.

**Chips:** 25 · 50 · 100 · 250 · Max.
- Chips outside the bounds are hidden.
- Max shows only when connected, and is `min(maxSpendFromBalance(balance), maxTotalSize)`.

**Below the chips**
- "Wallet: 1,204.33 USDC", or "You'll connect your wallet at the last step."
- "From 6.12 to 18,400.00 USDC on this term right now."
- At most one fault line (§5).
- A compact `PayoffCard`.

**Continue:** needs a valid amount (§6). It does not wait for the solver.

### Step 4 `review`

Order: "**Review.** Here's your trade.", restatement, `PayoffCard`, Try a rate with chart, caveats, Details, then the sticky `CtaBar` (acknowledgement + button; the checkbox never scrolls away at 375px).

**Serif restatement:** "You put in **100.00 USDC** on **Up** for **30 days**. If Aave's USDC borrow rate averages above **5.31%** until about **Nov 9**, you profit, up to **90.47 USDC**. If it averages below, you lose, up to all **100.00 USDC**."

## 3. Payoff presentation

### `PayoffCard`

The compact version drops row 1 and the sub-lines.

| Row | Value | Sub-line |
|---|---|---|
| What you put in | `totalBuyerRequired` (the typed amount until fresh) | "Returned when it ends, plus any gain or minus any loss." If there is a fee: "The 0.05 USDC protocol fee isn't returned." |
| What needs to happen | "Averages above 5.31%" | "over 30 days, until about Nov 9 · now 5.12%, 0.19 points below" |
| What you could lose | "Up to all 100.00 USDC" (never red) | "If it averages below about 2.66%, or if losses before the end use up your collateral." |
| Most you can make | "+90.47 USDC" (green only above 0) | "If it averages about 7.76% or more. Gains stop there." |

- If `!maxGainReachable`, show `bestCaseGain` with "Even if the rate averages 0%."
- All rounding goes against the buyer.

### Try a rate

**Sentence** (`aria-live`): "If the rate averages **5.12%** over 30 days, you'd get back **92.98 USDC** (−7.02)."
- Gains read "(+10.71, +11%)" in `text-success`.
- At the edges: "you'd lose all 100.00 USDC; it would be closed before the end" and "+90.47 USDC, the most you can make; it may be closed early at that point".

**Controls:** `range range-primary` slider (0.01% steps); chips "Now 5.12%" (default), "Break-even", "1 point lower", "1 point higher".

**Helper:** "Each 0.10 point changes this by about 3.69 USDC."

### `PayoffChart` (inline SVG)

x: "Average rate over 30 days (%)"; y ticks "+90.47", "0", "−100.00". The line is flat at −100.00, steps by the bounty at the loss edge, rises through break-even and is flat at +90.47 (mirrored for Down): `text-success` above 0, `text-base-content/45` below. Marks: break-even dot, dashed "Now", edge ticks, neutral scenario dot. `role="img"` plus an sr-only table of kinks.

### Caveats (always shown)

1. "Only the rate's average over the whole 30 days counts, not where it ends."
2. "If losses before the end use up your collateral, the position is closed and you lose all you put in, even if the rate recovers later." Down adds: "A short spike in Aave's rate can do this."
3. "Gains stop at about 90.47 USDC, however far the rate moves. Once gains reach that, anyone can close the position early and pay it out."
4. "You can close early from Portfolio: it settles what has built up plus the market's estimate for the time left, minus a {earlyExitFee}% fee. An expected future gain isn't paid; an expected future loss is charged now."
   - If `SwapCore.earlyExitGainCapped(id)`: "Closing early can only cut a loss."
   - If `!earlyExitAllowed`: "This term can't be closed early."
5. "Quoted from today's rates and fees, not a promise. Numbers move until your transaction confirms."

### Details (`Fact` rows)

Position size ("interest is worked out on this; nobody lends or borrows it"); "You pay fixed 5.31% a year (pool fee included)" or "You receive fixed … (pool fee taken out)"; collateral; bounty ("returned unless liquidated"); protocol fee ("not returned"); "Ends about Nov 9, 14:32; exact time set when it opens"; "Settles on growth of Aave V3's variable-borrow index"; price protection ("0.10 points / 0.5%; your wallet allows up to 100.50 USDC").

### While the solver works

- **First solve, or after an amount edit:** skeletons and "Working out your position…".
- **Watch-tick re-solve:** the last fresh values stay, dimmed, with "Updating…".
- **After 10 s:** "Still working… The network may be slow." with **Retry**.

## 4. Confirm and success

### Acknowledgement

"I could lose all of it (up to 100.50 USDC with the price-move allowance), even before it ends. The result depends on the 30-day average."
Add "It can't be closed early." when early exit is off. It clears on any rate, term, side or amount change and after an E510/E511/E513 revert, never on a watch-tick re-solve.

### Button

`<ConnectGate className="w-full" connectLabel="Connect wallet">` wraps `btn btn-primary btn-lg w-full`. `ticketAction()` shows the label for the first condition that holds:

1. `oracleInvalid` → "Pricing paused for this term"
2. No amount → "Enter an amount"
3. Amount fault → "Amount too small" / "More than this term can take" / "This term is full"
4. `solveFailed` → "Use the closest amount above"
5. Not fresh, settling, `slippageQuoteMissing` or `awaitingTotalSeed` → "Getting your quote…"
6. `insufficientBalance` → "Not enough USDC"
7. No ETH → "Add ETH for the network fee"
8. Box unticked → "Tick the box to continue"
9. `!isAllowanceLoaded` → "Checking approval…"
10. `isApproving` → "Approve in your wallet…"
11. `needsApproval` → **"Allow USDC"**
12. `isBuying` → "Opening your position…"
13. `safeQueued` → "Sent to your Safe"
14. `canSubmit` → **"Open Up position · 100.00 USDC"**
15. Otherwise → "Getting your quote…"

- Only 11 and 14 are enabled; 5, 9, 10 and 12 show a spinner.
- Helper under 11: "Step 1 of 2 · Lets Kairos move USDC from your wallet. You do this once per token."
- Helper under 12–14: "Step 2 of 2 · Opens the position. Your wallet also pays a small Ethereum network fee in ETH."

### Submit

Snapshot `{view, side, labels}`, then call `submit()`. A result sets `phase="done"`. A queued or failed outcome arrives through `onSubmitOutcome`.

### `TradeDone`

It replaces the card. No modal, no confetti.
- **Header:** `SuccessCheck`, "Your position is open.", "Up on Aave's USDC borrow rate · 30 days · ends Nov 9, 14:32" (event `entryTimestamp + swapTermSeconds`).
- **Facts:** put in (event collateral + bounty + fee), needs to average, most you could lose / make, position ID, transaction. Without an event, use the snapshot plus "Details will appear in Portfolio shortly."
- **Next steps:**
  1. "Nothing to do until Nov 9. Its value moves with the rate's average so far."
  2. "Follow it in Portfolio; you can close it early there for a {earlyExitFee}% fee." If early exit is off: "This term can't be closed early."
  3. "When it ends, claim it in Portfolio, or it's settled for you within about 7 days."
- **Buttons:** **View in Portfolio**; ghost **Open another** (back to `amount`, keeping rate, term and side).
- **URL:** becomes `?rate&term`, and the draft amount is cleared.

## 5. Non-happy states

- **Loading:** skeleton tiles; "Loading rates…".
- **No markets:** `EmptyState` "No rates to trade right now" / "Markets are paused or not open on this network."
- **RPC error:** "Can't reach Ethereum right now" with **Try again**. Quote errors use the 10 s Retry.
- **Geo-blocked:** ConnectGate's disabled `blockedLabel`. Browsing still works.
- **Not connected:** "Connect wallet". No Max, no balance.
- **Terms or screening pending:** "Finishing wallet checks. If your wallet asks you to sign the Terms, please do."
- **Rejected:** "You cancelled in your wallet. Nothing was sent."
- **Safe-queued:** "Sent to your Safe. Your position opens once your Safe's owners sign and execute it, then it appears in Portfolio."
- **E503:** "The smallest amount for 30 days is 6.12 USDC." **Use 6.12**.
- **E508:** "Right now 30 days can take up to 18,400.00 USDC." **Use 18,400.00** / **Try another term**.
- **Full:** "This term is full right now."
- **E423:** "This term's limit for the hour is used up. Try a smaller amount or wait a few minutes."
- **Solve failed:** "We couldn't size a position for exactly 100.00 USDC. The closest is 99.40 USDC." **Use 99.40** (`settledTotalString()`).
- **E510/E511/E513:** "The price moved while you were confirming, so nothing was opened and none of your USDC moved. Check the updated numbers and confirm again."
- **E605/E610:** "Quotes for this term are paused while a price feed updates. Try another term or come back shortly."
- **Balance:** "You need up to 100.50 USDC (100.00 plus a 0.5% price-move allowance). You have 80.00 USDC." **Use 79.59**.
- **No ETH:** "Your wallet needs a little ETH to pay Ethereum's network fee."
- **Terminated** (pair gone, `terminated`, or E304): back to `rate`, keeping side and amount. "The 30-day USDC market just closed to new positions. Pick another term."

## 6. Components and state

### New files

- `app/trade/layout.tsx`: metadata "Trade rates".
- `app/trade/page.tsx`: `useChainUrlSync()` and `<TradeFlow/>`. No `useSearchParams`.
- `components/guided/{Question,Tile,Fact,serif}.tsx`: moved out of `/borrow`.
- `components/trade/`:
  - `TradeFlow`: steps, URL, draft and pills. Renders steps 1–2, then `<TradeOrder key={marketId}/>`.
  - `RateTermStep {groups; rateKey?; termSec?; onRate; onTerm}`.
  - `DirectionStep {pair; side?; onSide}`: owns both `useSideQuote`s, which unmount with it.
  - `TradeOrder {market; marketId; side; amount; onAmount; acknowledged; onAcknowledge; step; onDone; onTerminated}`: runs `useSwapOrder({market, marketId, analyticsProduct:"trade", initialInputMode:"total", onSubmitOutcome})`; renders `AmountStep`, `ReviewStep` or `TradeDone`, so the hook and a pending submit survive Amount↔Review.
  - `PayoffCard {view; compact?}`, where `PayoffView = {quote; summary; state:"fresh"|"updating"|"pricing"}`.
  - `ZoneStrip`, `ScenarioExplorer`, `PayoffChart`, `CtaBar`.
- `hooks/useSideQuote.ts`: moved from `PredictionCard`, plus `oracleInvalid` and `unavailable`. PredictionCard must render identically.
- `hooks/trade/useTradeCatalogue.ts`: `groupPairsByRate` plus one `useReadContracts` (`staleTime: Infinity`) for token `symbol` and `SwapCore.getOracleIndexData(oracle)`; convention 0 (Cumulative) → `rateFloorWad = 0n`, else `null`.
- `hooks/trade/useTradeBalances.ts`: ERC-20 `balanceOf` polled every 15 s, plus `useBalance`.
- `utils/trade/{payoff,rateGroups,errors,ticketAction,urlState}.ts`: each with a tsx test.

### Edits

- `/borrow` and `PredictionCard` import the moved code. `LearnPredict` exports `RULES`.
- `"/trade"` is added to `launchGate`, the `middleware` matcher, `sitemap`, and `pageContext` (`ProductLine`, `PREFIX_LINES`, `JOURNEY_LINES`, with tests).
- A `test:trade` script runs inside `next:test`.
- A `/predict` link (Q1): "New here? Try the guided trade →".

**Reused:** `ConnectGate`, `InfoTip`, `LocaleNumberInput`, `SectionHeader`, `NetworkBanner`, `EmptyState`, `Modal`, `SuccessCheck`, `PredictGraphic`, `useAnimatedNumber`, `useCurrentReferenceRate`, `buildMarketPairs`, `netFixedRateWad`, `extractErrorCode`.

### State

`{rateKey, termSec, side, amount, acknowledged, step: rate|direction|amount|review, phase: step|done, notice, safeQueued}`.

**URL**
- Params: `rate` (`usdc`/`usdt`, or `usdc-<6 hex of oracle>` on a collision), `term` (days), `step`, `src` (read-only).
- Read once from `window.location.search`.
- A step change uses `pushState`, so browser back moves back one step. `popstate` re-reads the step.
- A rate or term change uses `replaceState`.
- The step is clamped to the first incomplete one.
- Side, amount, scenario and acknowledgement never go in the URL.

**Draft:** `sessionStorage["kairos:trade:draft:v1"] = {rate, term, side, amount}`, with every access in try/catch. Side and amount are restored only when rate and term match.

**Edits:** a new rate keeps the term if offered; a new term or side keeps the amount (re-checked); any edit clears the acknowledgement.

**Amount rule** (an effect on `[amount, totalModeReady, minTotalSize, maxTotalSize]`)
- If `totalModeReady && min ≤ n ≤ max`, call `applyTotalTarget(n)` when `Number(totalTarget) !== n`.
- Otherwise call `applyTotalTarget(0)` and show the fault.
- This defeats the hook's silent clamp.

**Insufficient balance:** `balance < (totalBuyerRequired !== null ? maxTotalInArg : amountBase·10_050/10_000)`.

**Analytics:** "Trade Step Viewed" `{step, rate, term, src}`, "Trade Direction Selected" `{side}`, "Trade Explainer Opened", "Trade Scenario Used" `{control}` (never the value), "Trade Fault Shown" `{kind}`; transactions under `product:"trade"`.

## 7. Contracts

### `useSwapOrder` (65c6c2e, flat return)

**Fields read:**
- `totalTarget: string`, `applyTotalTarget(rawTotal: number)`, `totalModeReady`, `minTotalSize`/`maxTotalSize` (numbers, 0 until ready), `swapTokenDecimalsNum`, `tokenSymbol`.
- `ownBaseRateValue?`, `utilFee?`, `riskPremiumWad`, `riskPremiumLoading`, `oracleInvalid`, `referenceRateWad?`, `liveSwapRateWad?`, `protocolFeeRateWad?`.
- `notionalForCalc`, `requiredCollateralBN`, `liquidationBounty`, `protocolFeeAmount`, `totalBuyerRequired`, `lpCollateralRequired`, `maxProfit`, `belowMinimum`, `quoteIsFresh`, `maxTotalInArg`.
- `notionalSolveSettling`, `totalRequiredSettling`, `totalSolvePending`, `solveFailed`, `awaitingTotalSeed`, `slippageQuoteMissing`.
- `isAllowanceLoaded`, `needsApproval`, `approve()`, `isApproving`, `canSubmit`, `isBuying`, `submit(): Promise<SwapOrderSubmitResult | undefined>`.

**Additive commit** (separate; parity-check `/market/[id]`, `/predict`):
1. Return the existing `settledTotalString()`.
2. Add optional `onSubmitOutcome?: (o: {kind:"queued"} | {kind:"failed"; error: unknown}) => void`, called on the no-hash branch and in `catch`; when supplied, skip the hook's E510/E511 toast.
3. `submit()`'s return type is unchanged, so `OrderWidget.tsx:785` is unaffected.

### `utils/trade/payoff.ts`

Pure functions; every number is bigint. Rates are signed WAD, amounts are base units, terms are seconds, `YEAR = 31_536_000n`, and division truncates.

```ts
export type Side = 0 | 1; // market.rateType: 0 Up (BUY_FIXED), 1 Down
export interface PayoffQuote { side: Side; notional: bigint; termSec: bigint; fixedLegWad: bigint;
  protocolFeeRateWad: bigint; buyerCollateral: bigint; bounty: bigint; protocolFee: bigint;
  totalIn: bigint; poolBacking: bigint; liqIncentiveWad: bigint; rateFloorWad: bigint | null }
export interface PayoffSummary {
  breakEvenWad: bigint;      // Up fixedLeg+pfRate; Down fixedLeg−pfRate
  maxLoss: bigint;           // totalIn
  maxGain: bigint;           // max(0, P − P·i/WAD − fee)  (Q3)
  maxGainAtExpiry: bigint;   // max(0, P − fee) = order.maxProfit
  lossEdgeWad: bigint;       // fixedLeg ∓ C·YEAR·WAD/(N·T)
  gainEdgeWad: bigint;       // fixedLeg ± (P − P·i/WAD)·YEAR·WAD/(N·T)
  maxGainReachable: boolean; // false iff floor set and Down gainEdge < floor
  bestCaseGain: bigint;      // reachable ? maxGain : pnl at floor
  unitsPerPoint: bigint;     // N·1e16·T/(YEAR·WAD)
}
summarize(q): PayoffSummary
payoffAtAverage(q, avgWad): { pnl; getBack; outcome: "liquidated"|"settled"|"maxGain"; returnBps }
//  raw = N·(avg − fixedLeg)·T/(YEAR·WAD), negated for Down
//  raw ≤ −C → liquidated, pnl −totalIn; raw ≥ P − P·i/WAD → maxGain, pnl = that − fee; else raw − fee
zoneAt(avgWad, upBE, downBE): "up"|"fees"|"down"        // equality → "fees"
payoffCurve(q, minWad, maxWad): { rateWad; pnl }[]      // ends, loss edge twice, break-even, gain edge
chartDomain(s, todayWad?, floorWad?): { minWad; maxWad } // edges, break-even, today; 15% padding; ≥ floor
roundRateForDisplay(w, "ceil"|"floor"): bigint        // to 0.01%
maxSpendFromBalance(b): bigint                         // b·10_000/10_051
toPayoffQuote(order, market, floor): PayoffQuote | null
```

**`toPayoffQuote`** returns null unless the quote is fresh, nothing is settling, and every input is defined. Down also needs `utilFee` and `!riskPremiumLoading`.

**`fixedLegWad`:** for Up, `liveSwapRateWad`. For Down, `netFixedRateWad(ownBaseRateValue, utilFee + riskPremiumWad)`.

### Other utils

**`classifyBuyError(e)`** (via `extractErrorCode`): rejection or code 4001 → `rejected`; E510/E511/E513 → `rateMoved`; E503 → `belowMin`; E508 → `capacity`; E423 → `hourlyLimit`; E605/E610 → `oracle`; E304 → `terminated`; else `other`.

**`ticketAction(s)`** returns `{label; enabled; busy; action}`.

**`groupPairsByRate(markets, marketIds)`** keys pairs by `${oracle}:${token}`, keeps the newest pair per term, sorts terms ascending, and marks terms under 7 days as `hidden`.

## 8. Risks, founder questions, exclusions

**Risks:** hook parity (isolated commit); path-dependent liquidation (caveat 2, acknowledgement); solver lag (dim and hold); RPC load (two previews only); Safe-queued approvals unreported (follow-up).

**Founder questions** (recommended default)
1. Menu: unchanged; one link from `/predict`.
2. 1-day term: hidden.
3. "Most you can make": 90.47 (pool-liquidation payout), not OrderWidget's 92.32; align OrderWidget later.
4. Approval: unlimited `approveMax`.
5. Chips: 25/50/100/250/Max, empty default.
6. Name: "Trade rates", counsel to review.
7. Analytics: new `"trade"` line.

**Excluded:** desktop side panel, auto-advance, tour, rate history, leverage/APR outside Details, notional and slippage editing, early exit and claim, USD values, shared-component changes, claims about the Dream video.

## 9. Acceptance

**Screenshots** (375×667 and 1440×900, light and dark, mock-chain harness): steps 1–2; step 3 empty, valid, below minimum, short balance; step 4 top and scrolled; Updating; TradeDone; Safe-queued; no markets. Each shows no horizontal scroll, a 28px amount on phones, no mint direction labels, red only on faults, green only on positive figures. The CTA is visible at 1280×720.

**`payoff.test.ts`:**
- Fixture A: C 98.04, bounty 1.96, P 92.32, total 100.00; break-even 5.31% (pnl 0 ±1); 5.60/4.90/5.12% → +10.71/−15.14/−7.02; loss edge 2.655% (shown 2.66%) liquidated; gain edge 7.76% → 90.47; `maxGainAtExpiry` 92.32 = `maxProfit`.
- Down twin: break-even 4.64%, edges 7.295%/2.214%, max 89.56. Protocol fee 0.06%: break-even 5.37%. 1-day 8×: edges 4.646–5.923%.
- Unreachable cap, null floor, `zoneAt` equality, bounty step, `/learn` OUTCOMES signs, rounding against the buyer, `maxSpendFromBalance(40.12e6) = 39.91e6`.

**Other tests:** `rateGroups`, `errors`, `pageContext`, `ticketAction` (all 15 rules), `urlState` (never writes side or amount; storage in try/catch).

**Must pass:** `next:lint`, `next:check-types`, `next:test`, `next build`.
