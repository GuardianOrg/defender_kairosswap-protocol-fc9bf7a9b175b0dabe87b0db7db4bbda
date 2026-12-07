# Plan: "Predict" page — revive prediction market cards

Branch: `claude/nifty-cray-gopasb`. Status: **implemented** (OrderWidget approach; both step-7 items approved and done).

## What exists today

The old view was never deleted. It is compiled and type-checks on `dev`:

| File | Role | State |
|---|---|---|
| `components/PredictionCards.tsx` (1117 L) | Pairs fixed/variable twins via `buildMarketPairs`, renders a lazy 1/2/3-col card grid, owns the Up/Down trade modal (`PredictionModal` + `PredictionModalContent`) with its own slider → quote → approve → `buySwap` flow | Live code, but modal quote logic has drifted (below) |
| `components/PredictionCard.tsx` (254 L) | One card per pair: oracle logo + description, current reference rate, duration/expiry, `{term} Rate Change` (indexer), long/short current yield, **Up ↑ / Down ↓** buttons | OK, minor fixes |
| `components/LazyPredictionCard.tsx`, `PredictionCardSkeleton.tsx` | Intersection-observer lazy mount + skeleton | OK |
| `app/market/predictions/page.tsx` | Legacy route still rendering the cards (in sitemap, not in nav); uses `useAllMarketsData` without the `terminated` filter | Superseded by this work |
| `app/market/home/page.tsx:26` | `SHOW_PREDICTION_CARDS = false` dead branch + unused `predictionCardsRef` | Dead |

## ABI / hook drift (audit result)

The `SwapCore.buySwap(bytes32,uint256,address,int256,uint256,uint256)` ABI is unchanged and the 6 args PredictionCards sends are correct in order and type. Every imported hook still exists with the same signature. The drift is **semantic**: the contract grew pair-level collateral pricing, fee/bounty pull, dust + capacity gates and slippage bounds, and the live `OrderWidget` was rewritten around them while the legacy modal was not:

- **a. Wrong base rate for buyer collateral** — modal passes the twin's base rate only; contract (and OrderWidget) use abs-max(own, twin). Under-quotes collateral on cumulative pairs.
- **b. Approval short by protocolFee + liquidationBounty** — `transferFrom` revert on Place Trade whenever `liquidationIncentive > 0`.
- **c. `isAllowanceLoaded` ignored** — button reads "Place Trade" while allowance is still loading.
- **d. Leverage quoted at dust notional** — passes whole tokens where `Views.calculateSwapRate` wants base units → "Current Return" too optimistic.
- **e. Available liquidity keyed off reference rate, not base rate** (also in `PredictionCard.tsx:67,74`) — capacity differs from the E508 gate.
- **f. No min-notional (E503) floor** on the slider.
- **g. Slider max is 10% of liquidity** (2-arg `calculateMaxNotionalSize`) vs 100% in OrderWidget.
- **h. Slippage bounds hard-disabled** (`maxInt256, 0n, maxUint256`) — valid tx, zero protection; OrderWidget exposes rate/fee/total bps.
- **i. Risk premium passed while loading** (`0n`) — quotes a premium market as premium-free for a beat.
- **j. No receipt wait / `SwapCreated` parse / optimistic position / success modal.**
- **k. Gating re-implemented by hand** instead of `<ConnectGate>`; `app/market/layout.tsx` has no `EarlyAccessGate`, so a revived route gets none for free.
- **l. Terminated markets not filtered** in the legacy page → pairs a paused market (E304).

Housekeeping found: dead `PredictionCardsHandle.openBest` + the whole `onYieldUpdate` pipeline feeding it (no caller anywhere); 13 `[PICK_WINNER]` `console.log`s (+1 unconditional log inside `useMarketYield`, `utils/swapMarkets/index.ts:2746`); deprecated `FundingButton`/slider props never passed; a manual `useTheme()` dark-mode branch driving hardcoded `text-gray-*`/`text-white` classes; four hand-rolled hover tooltips where DaisyUI `tooltip` is used elsewhere in the same file; `PredictionCard`/`LazyPredictionCard` shadow the typed `MarketPair` with a local `any` version; `useIntersectionObserver` load-more trigger freezes on first sight so it effectively loads everything.

## Approach (recommended): host `OrderWidget` in the modal instead of patching the legacy quote flow

`components/OrderWidget.tsx` already implements a–k against the current contract and takes exactly what the card knows: `{ market, marketId, markets, marketIds, onTransactionSuccess }`. Replacing `PredictionModalContent` (+ `FundingButton`, `CollateralNeededSlider`, ~600 lines) with `<OrderWidget market={side} marketId={sideId} markets marketIds />` inside the existing `Modal size="lg"` removes every drift item in one move and keeps a single buy path to maintain. The card's Up/Down button picks the side (fixed twin for Up, variable twin for Down) — same UX, same modal header (logo, description, "Rates Going Up/Down"). Fallback if OrderWidget doesn't fit the modal visually: keep the legacy modal and fix a–k individually (bigger diff, second buy path to maintain).

## Steps

1. **Route** — `app/predict/page.tsx` (client) + `app/predict/layout.tsx` with `getMetadata({ title: "Predict" })`. Wrap in `EarlyAccessGate` to match `/market/[marketId]`.
2. **Data** — same source as `/markets`: `useAllMarketsView(0, 100, true)` → allowlist filter (`useMarketWhitelist`) → drop `terminated`. Extract this into a small shared hook (`useDiscoverableMarkets`) so `/predict` doesn't copy 40 lines from `market/home`; `market/home` can adopt it in a follow-up (left untouched here to keep the diff reviewable).
3. **Filters** — sticky `filter-bar` like `/markets`: `MarketNetworkFilter`, **Swap Term** select (built from the markets' `swapTerm` values, `formatSwapTerm`), **Collateral Token** select. Term **defaults to 1 day (86400 s)** when any 1d market exists on the chain, otherwise "All Terms"; selection reflected in `?term=` so links are shareable. No rate-direction filter: cards are pairs, and filtering by `rateType` before pairing breaks `buildMarketPairs` (that is what the legacy page did). Loading / error / empty states reuse `TableSkeleton` / `EmptyState`, keeping the filter bar mounted so the network switcher stays reachable.
4. **PredictionCards.tsx** — swap the modal body for `OrderWidget`; delete `PredictionModalContent`, `FundingButton`, `CollateralNeededSlider`, `PredictionCardsHandle`/`openBest`, the yield-table pipeline, `[PICK_WINNER]` logs, commented-out blocks, and the `useTheme` branch; replace `text-gray-*` with `text-base-content/…`; fix the load-more observer (`freezeOnceVisible: false`). Drop `forwardRef` since no consumer uses the handle.
5. **PredictionCard.tsx / LazyPredictionCard.tsx** — import the typed `MarketPair` from `utils/buildMarketPairs`; pass `useBaseSwapRate(...)` (with `watch`) to `useAvailableLiquidity` instead of the reference rate; remove `onYieldUpdate` + its log; align skeleton `mt-4` → `mt-2`. Gate the stray `console.log` in `useMarketYield`.
6. **Wiring** — header `appMenuLinks`: add `{ label: "Predict", href: "/predict" }` (after Markets); `utils/launchGate.ts` `APP_ROUTE_PREFIXES` + `middleware.ts` matcher: add `/predict`; `app/sitemap.ts`: add `/predict`.
7. **Legacy route** — *needs your call:* `app/market/predictions/page.tsx` → replace with a `redirect("/predict")` (keeps old links working) or leave as is. Also propose removing the dead `SHOW_PREDICTION_CARDS` branch + `predictionCardsRef` from `market/home`. I will not delete either without an explicit yes.

## Verification

- `pnpm next:check-types` and `pnpm next:lint` — compare against the baseline error set (the sandbox install resolves newer transitive deps than the lockfile and shows 20 pre-existing errors in admin tools / scaffold hooks; none in files this plan touches). Target: zero new errors.
- `pnpm next:build` (production build — lessons.md: lint/typecheck alone don't count as verified).
- Manual: `/predict` loads with the term filter on 1d, cards pair correctly, Up/Down opens the modal with `OrderWidget` on the right side; `/markets` unchanged.

## Out of scope

Redesigning the card visuals for the Blueprint theme beyond removing hardcoded grays; adding a rate-direction filter; touching `OrderWidget` itself.

## Review (post-implementation)

- **Modal = OrderWidget.** `PredictionCards.tsx` went from 1117 to ~150 lines: `PredictionModalContent`, `FundingButton`, `CollateralNeededSlider`, the `openBest` handle and yield pipeline, and all `[PICK_WINNER]` logs are gone. The modal keeps the logo/description header and hosts `<OrderWidget key={sideId} …>`, so every drift item a–k is closed by construction. Switching Fixed/Floating inside the modal uses a new optional `onSelectSide` prop on `OrderWidget` → `MarketDirectionSelector` (falls back to the existing `router.push` when absent), and the `key` remounts the widget with fresh state as the market page would.
- **Card fixes.** `PredictionCard`/`LazyPredictionCard` use the typed `MarketPair`; available liquidity is keyed on each side's own base rate (`useBaseSwapRate(..., {watch:true})`); skeleton action row aligned (`mt-2`). The unconditional `console.log` in `useMarketYield` was removed.
- **Page.** `/predict` (+ `layout.tsx` with metadata and `EarlyAccessGate`) reads markets through the new `hooks/useDiscoverableMarkets` (active + allowlist + not terminated), filters by Swap Term (default 1 day when present, `?term=` overrides and is written on explicit picks) and Collateral Token, and reuses the `/markets` filter bar, empty/error states and network banner. Loading shows six card skeletons.
- **Wiring.** Header "Predict" after Markets; `/predict` in `APP_ROUTE_PREFIXES`, the middleware matcher and the sitemap (replacing `/market/predictions`). `/market/predictions` now `redirect("/predict")`. `SHOW_PREDICTION_CARDS` + `predictionCardsRef` removed from `market/home`.
- **Verification.** `tsc`: zero new errors vs the sandbox baseline (20 pre-existing, all in admin tools / scaffold hooks, caused by the isolated install resolving newer transitive deps). `next lint`: clean. `next build` (with the repo's `NEXT_PUBLIC_IGNORE_BUILD_ERROR=true` switch, needed only because of those baseline errors): succeeds, `/predict` static at 8.4 kB. Six `indexedDB is not defined` lines print during static generation from a wallet-library chunk; they are not route-specific and not introduced here. Not exercised in a browser with a wallet — the trade path is OrderWidget's, unchanged.
- **Follow-up (card quotes).** Each card now shows, per side (Up ↑ / Down ↓): *Expected {term} Return* (green when > 0, muted otherwise — no red), its *APR* (simple annualisation via `calculateAPR`), and *Break-even* — the reference-rate level at which `OrderWidget`'s current spread is zero: `base + utilFee + riskPremium` on BUY_FIXED, `base − utilFee − riskPremium` on BUY_FLOATING, quoted at the same 1%-of-liquidity trade size, null until util fee and premium have resolved. `useMarketYield` additionally returns `aprValue`/`aprFormatted`. Footer got a launch-gated Predict link; header label map updated. PR: https://github.com/kairosswap/protocol/pull/1295.
