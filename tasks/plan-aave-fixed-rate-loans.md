# Plan: Aave Fixed-Rate Loans (`/borrow`) + Portfolio "Loans" tab

Branch: `claude/keen-ride-ipab7w` (off `dev`). Scope: `kairosswap/protocol` only — `getrocko/rockorefi` is a
read-only reference for the Aave calls. Status: **approved and implemented** — progress and review in `tasks/todo.md`.

## Context

`/fix-rate` today hedges a loan the user *already has*: it quotes a BUY_FIXED swap and the user pays the swap's
upfront cost from wallet USDC (approve + buySwap). Nothing lets a user *originate* a fixed-rate loan. Goal: one page
where a user picks a USDC/USDT amount, a major collateral and a fixed-rate term, then signs **one transaction** that
supplies collateral to Aave V3, borrows, and buys the matching Kairos swap — plus a portfolio view that pairs their
Aave debt with their hedge swaps and offers to hedge any unhedged debt.

What exploration established:
- **Only mainnet has real hedge markets**: Aave V3 USDC + USDT variable-borrow BUY_FIXED markets at 1d/30d/60d/90d
  (`tasks/prodMarkets.config.ts`, `market_whitelist.ts`); Base's Aave markets use mock tokens; prod frontend = mainnet.
  Every tenor of an asset shares one reference oracle: USDC `0x2beE…F380`, USDT `0x6e77…7e9E`.
- That oracle is `CumulativeIndexBorrowAave` = Aave `getReserveNormalizedVariableDebt`, the exact index a variable
  debt accrues on. Floating leg over the term = `N·(I_T/I_0 − 1)` = the interest on a debt of `N` → a swap with
  notional == debt at t0 hedges that debt's interest exactly (inside the band below).
- `SwapCore.buySwap(marketId, notional, onBehalfOf, rateBound, maxMarkup, maxTotalIn)` (SwapCore.sol:756) pulls from
  `msg.sender`, gives the position to `onBehalfOf`, no auth check → a router can buy for the user. Payouts/escrow go to
  the user. The indexer stores `buyer = onBehalfOf` and `caller = msg.sender` (`indexer/src/swapCore.ts:1001`), so
  router swaps appear in the user's portfolio with **no indexer change** and are tagged by `caller == router`.
- SwapCore / Utils are 786 B / 51 B from EIP-170 → the feature is a **standalone periphery contract**. Any new `.sol`
  under `contracts/` enters bounty scope unless excluded → it lives in `contracts/fixedrate/` (tests in `test-foundry/fixedrate/`), excluded from the bounty export as an integration outside the protocol.
- rockorefi `RockoFlashRefinance.sol` gives the Aave pattern: `supply(…, onBehalfOf=user)`, `borrow(…, 2, ref,
  onBehalfOf=user)` under credit delegation; borrower is **always `msg.sender`**; `forceApprove` everywhere (USDT,
  Cyfrin 7.1.2); reset approvals; resolve Aave token addresses on-chain (7.2.6); contract holds nothing after.
- Mainnet params: L = 2 (30d/60d), 1.75 (90d), 8 (1d); `liquidationIncentive` 2%; `minCollateral` 5 USDC per side →
  minimum loan ≈ 2.5k (30d) / ≈ 0.7k (90d) at 5% (`useFixRateQuote` already exposes `belowMinimum`/`minNotionalRequired`).

### The hedge is a band, not a perfect fix (disclosed + acknowledged in the UI)
Per unit notional, with C = buyer collateral, P = pool backing, i = liquidationIncentive, s = swap rate
(`Utils.isSwapLiquidatable` Utils.sol:1531; settlement caps Utils.sol:798/820):
- **Cap** — pool side liquidated when floating − fixed accrued ≥ `P·(1−i)/N`: the user is paid P early and the loan is
  variable for the rest of the term. Display `cap = s + P·(1−i)·Y/(N·T)` (≈ s + b/L: 5% → ~7.5% 30d, ~7.8% 90d).
- **Floor** — buyer side liquidated when fixed − floating accrued ≥ `C/N`: the user forfeits the prefunded collateral
  plus the bounty (C·i), and the loan continues variable (at the low rate). Display `floor = s − C·Y/(N·T)` (≈ s·(1−1/L)).
  `ARCHITECTURE.md:286` calls this unreachable, but that assumes a full-term prefund (L ≤ 1; the fixture uses 0.95);
  step 1 adds a test at mainnet L. If it proves unreachable, the UI shows only the cap.
- Thresholds are widest early in the term, so the at-maturity band is the conservative display. The portfolio
  computes it per swap from the indexer's stored `buyerCollateral` / `poolCollateralBacking`.
- The swap collateral comes back to the user's **wallet** at settlement; it does not repay Aave automatically.

## Decisions (confirmed with user)
- Swap upfront cost is **added to the Aave loan** (no wallet USDC needed); new-loan notional == total new Aave debt.
- **One signed transaction**: our contract batches every step; authorizations are gasless signatures (see §2).
- Terms: **30d / 60d / 90d** (`MIN_LOAN_TERM_SECONDS = 7 days`; 1d hidden).
- **Protection band shown + acknowledged** with the variable-rollover disclaimer (one required checkbox).

## Improvements over the original proposal
1. Swap cost financed inside the loan → 100% of the new debt is hedged, zero wallet USDC required.
2. **One router entry point for both flows**: new loan (collateral + borrow + swap) and "hedge existing debt"
   (borrow only the swap cost, swap notional = uncovered debt + cost) — the portfolio's Lock-rate CTA is also one tx.
3. **Hedge-basis allowlist on-chain**: the router only buys markets whose reference oracle is the configured Aave
   borrow-index oracle for the borrowed asset, so the floating leg is always the real Aave index for that loan
   (`createMarket` is permissionless, so a self-describing oracle check alone could be spoofed).
4. **Health-factor floor + deadline** checked in the router after borrowing.
5. Protection-band disclosure; rollover countdown; Settle / Re-lock CTAs after expiry.
6. Collateral risk presets (HF 2.0 / 1.6 / 1.3) and "use my existing Aave collateral".
7. Sub-week tenors hidden from the loan product.

## 1. Contract — `contracts/fixedrate/AaveFixedRateLoanRouter.sol`

Stateless: no owner, admin, fee, upgradeability or `receive()`. solc 0.8.34, OZ 5.0.2 (`SafeERC20`, `IERC20Permit`,
`ReentrancyGuard`). Immutables `SWAP_CORE`, `POOL`, `WETH`; constructor also takes `(borrowAssets[], referenceOracles[])`
written once into a mapping with no setter (new reference oracle ⇒ redeploy the router; it is cheap).

```solidity
struct OpenParams {
  address collateralAsset; uint256 collateralAmount; // amount 0 → no new collateral; WETH + msg.value → wrap ETH
  address borrowAsset;     uint256 borrowAmount;     // new Aave debt (new loan: == notional; hedge-existing: ≈ maxTotalIn)
  bytes32 marketId;        uint256 notional;         // swap notional
  int256  rateBound;       uint256 maxTotalIn;       // buySwap slippage bounds (loanOut ≥ borrowAmount − maxTotalIn is implied)
  uint256 minHealthFactor; uint256 deadline;
}
struct Sig { uint256 value; uint256 deadline; uint8 v; bytes32 r; bytes32 s; } // deadline == 0 → skip
function openFixedRateLoan(OpenParams calldata p, Sig calldata delegationSig, Sig calldata collateralPermit)
  external payable nonReentrant returns (bytes32 swapId, uint256 loanOut);
```
Invariant: no function takes an `onBehalfOf`/`from`; the borrower is always `msg.sender`, so leftover delegation or
permit allowance to the router is only usable by the user themselves.

Flow:
1. `block.timestamp <= deadline`. `ISwapCore(SWAP_CORE).markets(id)` → `Types.Market` (same pattern as
   `KairosBuyerAdapterFactory.sol:98`; mainnet ABI returns the same 22 fields): require `exists`, `rateType == BUY_FIXED`,
   `swapToken == borrowAsset`, `referenceRateOracle == referenceOracleOf[borrowAsset]`. Reject `collateralAsset == borrowAsset`.
2. Delegation sig (if given) → `variableDebtToken.delegationWithSig(msg.sender, this, …)` in try/catch (front-running
   safe), then require `borrowAllowance(msg.sender, this) >= borrowAmount` (custom error, not an opaque Aave underflow).
   Debt token from `POOL.getReserveData(borrowAsset)`.
3. Collateral: if `msg.value != 0` require `collateralAsset == WETH && msg.value == collateralAmount`, wrap, ignore the
   permit; else if `collateralAmount > 0`: permit in try/catch → require allowance → `safeTransferFrom(msg.sender)`.
   `forceApprove(POOL)` → `supply(onBehalfOf = msg.sender)` → approve 0.
4. `before = balanceOf(this)`; `POOL.borrow(borrowAsset, borrowAmount, 2, 0, msg.sender)`.
5. `forceApprove(SWAP_CORE, maxTotalIn)` → `buySwap(marketId, notional, msg.sender, rateBound, 0, maxTotalIn)` → approve 0.
6. `loanOut = balanceOf(this) − before` (includes a protocol-fee refund `Utils.distributeProtocolFee` sends to
   `msg.sender`, Utils.sol:2015) → transfer to the user.
7. `getUserAccountData(msg.sender).healthFactor >= minHealthFactor`.
8. `emit FixedRateLoanOpened(user, collateralAsset, collateralAmount, borrowAsset, borrowAmount, notional, loanOut, marketId, swapId)`.

Supporting files: `contracts/fixedrate/interfaces/aave/{IAaveV3Pool,ICreditDelegationToken,IWETH9}.sol` (minimal);
`contracts/fixedrate/mocks/MockAaveV3LendingPool.sol` (supply / borrow / delegation + sig / account data / normalized debt).
Deploy: `deploy/prod/23_deploy_aave_fixed_rate_loan_router.ts` (pattern `22_deploy_swap_position_wrapper.ts`), mainnet
only; Pool + WETH from `@bgd-labs/aave-address-book` (existing hardhat dep), oracles from the deployment records. The
actual mainnet deploy + `generateTsAbis` is an ops step we do together; the UI stays disabled until the router exists
in `deployedContracts`.

**Collateral auto-enable (settled by the step-0 spike).** If current Aave no longer turns on collateral for a supply
made `onBehalfOf` the user, a post-hoc `setUserUseReserveAsCollateral` is useless (the borrow is inside the router).
Fallbacks, in order: Aave's position-manager approval (if live on mainnet) letting the router enable it on the user's
behalf; else the user supplies directly in the same batch and calls the router with `collateralAmount = 0`. Either way the
UI checks `getUserReserveData.usageAsCollateralEnabled` — an existing aToken balance with collateral switched off is not
re-enabled by a supply.

## 2. Frontend

### `/borrow` page (nav "Borrow Fixed")
Register in `components/Header.tsx` `appMenuLinks`, the `middleware.ts` matcher and `utils/launchGate.ts`
`APP_ROUTE_PREFIXES` (kept in sync); `layout.tsx` via `getMetadata`. Cross-link with `/fix-rate`.

**`utils/aave/`** (new)
- `addresses.ts` — mainnet Pool / DataProvider (`0x0a16…bECD`, already used by the oracle stack and
  `walletPositions/adapters/aaveV3.ts`) / Oracle / WETH; collateral majors ETH, WETH, wstETH, WBTC, cbBTC with a
  `permit` flag (wstETH, cbBTC expected yes, WETH, WBTC no — confirmed in the spike). Reuse `walletPositions/tokens.ts`.
- `abis.ts` — minimal ABIs: Pool `getReserveData` / `getUserAccountData`; DataProvider `getReserveConfigurationData` /
  `getReserveCaps` / `getPaused` / `getUserReserveData` / `getSiloedBorrowing` / `getUserEMode`; Oracle
  `getAssetsPrices`; debt token `name` / `nonces` / `borrowAllowance` / `approveDelegation`.
- `math.ts` + `math.test.ts` (`tsx`, like `fixRateScenarios.test.ts`):
  - Aave rate → term-equivalent simple rate `(e^{rT/Y} − 1)·Y/T`, matching the swap's floating-leg basis; Aave APY is
    shown secondary.
  - Required collateral for a target HF, counting the user's existing collateral, debt and average liquidation
    threshold. Also: the LTV constraint, the resulting HF and the liquidation price.
  - The band (cap/floor above).
  - One-pass notional estimate `N = loan / (1 − c)`, with `c ≈ (b+rp)·T/(Y·L)·(1+i) + feeRate·T/Y` from values
    already loaded, so the loan is quoted once at N instead of twice.
- `hooks.ts` — `useAaveReserve`, `useAaveUserAccount`, `useAaveCollateralOptions` (one multicall).
  - Collateral options keep only assets with LTV > 0 that are active, not frozen or paused, have supply-cap headroom
    and are not isolated.
  - Borrow checks: liquidity from the virtual underlying balance plus borrow-cap headroom.
  - Block the page when the user is in e-mode or already holds siloed or isolation-mode debt.

**`utils/fixedRateLoan.ts`** (new; the router is mainnet-only while scaffold's `ContractName` is typed off Base,
`utils/scaffold-eth/contract.ts:111` — so use a checked-in `as const` router ABI + `deployedContracts[chainId]` address,
`simulateContractWriteAndNotifyError`, and `useTransactor`, as `fixRate.ts:542` does for SwapCore)
- `useAaveHedgeMarkets(borrowAsset)`: wraps `useFixRateMarketGroups()`.
  - Keeps markets whose reference oracle is the router's configured oracle, read on-chain from the router.
  - Drops terms under 7 days.
- `useFixedRateLoanQuote`: estimates N, then calls the existing `useFixRateQuote` (utils/fixRate.ts:320) once at N.
  Outputs:
  - `rateBound` and `maxTotalIn` (reuse `DEFAULT_*_SLIPPAGE_BPS`). Widen the 50 bps total-in pad if testing shows E513
    is the common revert.
  - Minimum received, all-in rate (swap rate + protocol fee rate) and band.
  - E503/E508 checks run against N, not the loan amount.
- `useOpenFixedRateLoan`: signs `DelegationWithSig` and the permit with `useSignTypedData`.
  - Non-permit tokens get an exact-amount approval, never `approveMax`.
  - EIP-7702 accounts are treated as EOAs.
  - Safe wallets: approve + `approveDelegation` + router go in one atomic Safe transaction via `getSafeAppsSdk().txs.send`
    (`utils/safeWallet.ts`).
  - Pad the gas estimate, because `buySwap` may poke oracles.
- Shared helper: move `SwapCreated` receipt parsing out of `OrderWidget` so the success modal and `addOptimisticSwap`
  work from the router receipt.

**Page**: reuses `LocaleNumberInput`, `ConnectGate`, `InfoTip`, the corner-bracket motif and `FixRateStressTest`.
1. **Borrow**: USDC/USDT toggle and amount, available liquidity and borrow-cap headroom, and the variable rate today.
2. **Collateral**: asset chips showing wallet and existing Aave balances.
   - A risk preset sets the required amount, which the user can edit.
   - Shows the resulting HF, liquidation price and LTV.
   - Warns on insufficient balance or collateral switched off.
3. **Fixed term**: 30d/60d/90d chips, each with its live all-in rate and "fixed until <date>", plus the band.
   - Required checkbox: *"Your rate is fixed until <date> while Aave's rate averages between A% and B%. After <date>, or if
     the swap closes early, your Aave loan continues at the variable rate. You can re-lock from Portfolio."*
4. **Review & sign**: you receive ≥ X, total Aave debt N (includes swap cost U), all-in fixed rate vs variable, and HF.
   - One button walks the needed steps; for ETH or permit collateral it is just "Sign & open".
5. **Success modal**: reuses and extends `FixRateSuccessModal`, calls `addOptimisticSwap`, then "View loan" goes to
   `/portfolio?view=loans`.

**One transaction, batched in our contract (user decision, 2026-09-25).** All steps (collateral pull, Aave supply,
borrow, swap purchase, payout) run inside `openFixedRateLoan`. No wallet-level batching (EIP-5792 dropped). The only
thing a contract cannot do for the user is authorize itself, so every authorization is a free off-chain **signature**,
never a transaction:
- Borrowing on the user's behalf: Aave `delegationWithSig` signature.
- Collateral: native **ETH** needs nothing (router wraps); **wstETH / cbBTC**: EIP-2612 permit signature;
  **WETH / WBTC** (no permit): Uniswap **Permit2** signature (router adds a `permit2` collateral path), which works
  without a transaction only when the user has already approved Permit2 for that token. Otherwise (user decision):
  a **one-time exact-amount approve** before the single loan transaction, flagged on the chip ("first use needs an
  approval"). All five collaterals stay.
- Safe multisigs can't produce these signatures; they get one atomic Safe transaction (approve + `approveDelegation`
  + router) via `getSafeAppsSdk().txs.send`.

### Portfolio — "Loans" tab (`app/portfolio/page.tsx`)
Add a `"loans"` value to the `?view=` union (plus its tab button), and a new `components/portfolio/FixedRateLoansTab.tsx`.
Aave debt comes from the existing `useWalletPositions` + `findMatchingGroup` (`fix-rate/page.tsx:166`). Swaps come from
`useSwaps({ buyer })` open BUY_FIXED swaps on the matching markets. For each borrowed asset:
- **Loan**: outstanding debt, the variable rate now (and Aave APY), collateral, HF, and a link to Aave to manage or repay.
- **Hedge**: paired swaps (notional, fixed rate, expiry date + countdown, a "via Borrow Fixed" badge when
  `caller == router`), coverage %, blended effective rate, band, and early-close status.
  - Coverage above 100% (debt repaid, swap still open) is shown as over-hedged.
- **CTAs** (owner only; hidden on `/portfolio/[address]`):
  - Coverage under 95% → **Lock rate** modal (`LockRateModal.tsx`). It is the same router call with no collateral,
    `borrowAmount ≈ maxTotalIn` and `notional = uncovered debt + cost`, so still one transaction.
  - After expiry → "now variable at Y%", plus Settle (the existing `makePayment` path; the payout goes to the wallet) and
    Re-lock.
- Empty state links to `/borrow`.

## 3. Order of work
0. **Fork spike** (blocks the rest; needs a mainnet RPC as `FORK_RPC_URL`). On a mainnet fork, confirm:
   - Whether a supply made on the user's behalf switches collateral on, and whether position managers are live.
   - The `delegationWithSig` domain and typehash.
   - Permit support for WETH, wstETH, WBTC and cbBTC.
   - Gas for the full transaction.
   - Whether buyer-side liquidation is reachable at L = 1.75–2.
1. Router, interfaces, mock and deploy script, with Foundry unit and fork tests.
2. `utils/aave` (with math tests) and `utils/fixedRateLoan.ts`.
3. `/borrow` page and route registration.
4. Portfolio Loans tab and Lock-rate modal.
5. Permit2 collateral path for WETH/WBTC.
6. `tasks/todo.md` entry with a review section.

## 4. Verification
- **`pnpm test:foundry`**, file `test-foundry/fixedrate/AaveFixedRateLoanRouter.t.sol`. Setup: the mock lending pool, a real
  `CumulativeIndexBorrowAave` as the market's reference oracle, and a real SwapCore via `CoreDeployer`. Cover:
  - Access: the borrower is always `msg.sender`, a third party can't use someone else's delegation, and a front-run
    signature still succeeds while a bad one fails with the custom error.
  - Market checks: markets whose oracle isn't allowlisted, BUY_FLOATING markets, non-existent markets and a wrong token
    are all rejected.
  - Input checks: the deadline and HF floor are enforced. ETH sent with non-WETH collateral or a zero amount reverts, and
    `collateralAsset == borrowAsset` reverts.
  - USDT uses `forceApprove`, and a protocol-fee refund (reverting multisig) lands in `loanOut`.
  - Afterwards the router holds no balances and no allowances.
  - The hedge-existing path works, and buyer-side liquidation is checked at mainnet leverage.
- **`FORK_RPC_URL=… forge test --match-contract AaveFixedRateLoanRouterFork`**. Pinned block; self-skips without an RPC,
  like `MorphoRawApyBlendCanonicalJensenFixed.t.sol`. Uses real Aave and SwapStore `0x8d27…2895`. Cover:
  - ETH/WBTC/wstETH/cbBTC × USDC/USDT.
  - Debt equals the notional ± 2 wei, and the swap is owned by the user.
  - Settle at maturity and check the payout reaches the user. No warping past oracle staleness before `buySwap`.
- **Contracts**: `pnpm hardhat:size-check`, `pnpm hardhat:lint`.
- **Frontend**: `pnpm next:lint`, `pnpm next:check-types`, and the new `tsx` math tests. Band values are checked against
  numbers from a Foundry test. **`pnpm next:build`** is the real frontend gate (per lessons.md).
- **Manual end-to-end**: deploy the router on an anvil mainnet fork and point the app at it. Open a loan with ETH and with
  WBTC, check the Loans tab pairing, and run Lock rate on an unhedged loan.
