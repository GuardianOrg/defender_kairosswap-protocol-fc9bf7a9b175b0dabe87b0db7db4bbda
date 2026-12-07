# SwapCore Security Audit Documentation

## Overview

**SwapCore** is an AMM-based interest rate swap market that enables users to trade interest rate derivatives through an automated market maker (AMM) mechanism. The protocol allows two types of participants:

- **Liquidity Providers (LPs)**: Supply collateral to provide liquidity to markets and earn fees from swap transactions
- **Buyers**: Enter interest rate swap positions by providing collateral to markets and buying swaps

The system creates paired markets for each interest rate swap:
- **Fixed Rate Market** (rateType = 0): Buyers pay fixed rates, receive floating rates
- **Floating Rate Market** (rateType = 1): Buyers pay floating rates, receive fixed rates

## Core Data Structures

### Market Structure
- **Pool**: Tracks LP shares, total collateral, locked collateral, and total value
- **SwapPosition**: Individual swap positions with collateral, rates, and settlement data
- **LpPosition**: LP share ownership in a specific market

### Key Mappings
- `markets[bytes32]`: Market data by market ID
- `swapPositions[bytes32]`: Swap data by swap ID  
- `lpPositions[marketId][address]`: LP shares by market and user
- `globalBuyerBalance[address][token]`: Buyer collateral by user and token
- `userSwaps[marketId][address]`: User's swaps by market

## Main Function Analysis

### 1. createMarket Function

**Purpose**: Creates a new interest rate swap market pair (fixed and floating rate markets) with all required parameters and tracking fields. The parameters define the market, terms, and oracles. 

**Function Signature**:
```solidity
function createMarket(
    address collateralPriceOracle,
    address referenceRateOracle,
    address baseSwapRateOracle,
    address swapToken,
    uint64 liquidationThreshold,
    uint32 swapTerm,
    uint32 paymentTerm,
    uint256 feeSpread,
    uint256 maxAdjustmentImpliedBaseRate,
    uint256 minUtilFeeWad,
    uint256 maxUtilFeeWad,
    uint256 earlyExitDiscountFactor,
    uint256 earlyExitFee
) external returns (bytes32 fixedMarketId, bytes32 floatingMarketId)
```

**How it Works**:

1. **Access Control**:
   - Only contract owner or whitelisted users with `Creator` role can create markets
   - Uses `_isUserWhitelisted(msg.sender, Types.MarketRole.Creator)` check
   - Permissioned for now but will be permissionless at full launch.

2. **Market Pair Creation**:
   - Creates two markets simultaneously: fixed rate (rateType = 0) and floating rate (rateType = 1)
   - Both markets share identical parameters except for `rateType` which creates corresponding markets
   - Uses current block timestamp for market ID generation

3. **Parameter Validation**:
   - Calls `Utils.validateMarketParams()` to validate all input parameters
   - Validates oracle addresses are non-zero
   - Ensures liquidation threshold is between 0 and 1e18 (0-100%)
   - Validates swap and payment terms are positive
   - Ensures fee spread is positive

4. **Market ID Generation**:
   - Uses `Utils.generateMarketId()` with keccak256 hash of parameters + timestamp + nonce
   - Includes: oracles, swap token, terms, rates, fees, and timestamp
   - Ensures uniqueness through timestamp inclusion

5. **Cross-Reference Setup**:
   - Sets `correspondingMarketId` for both markets to link them
   - Fixed market points to floating market and vice versa

6. **Market Initialization**:
   - Calls `_initializeMarket()` for both markets
   - Fetches initial reference rate from Chainlink oracle
   - Initializes all market state variables with default values

**Market Initialization Details** (in `Utils.initializeMarket`):

1. **Core Parameters**:
   - Sets oracle addresses and swap token
   - Configures liquidation threshold, swap term, payment term
   - Sets rate type and fee spread

2. **Rate Initialization**:
   - `weightedAverageFixedRate = 0` (no swaps yet)
   - `cumulativeFloatingIndex = 1 * WAD` (starts at 1)
   - `lastUpdate = block.timestamp`

3. **Pool Initialization**:
   - All pool values start at 0 (shares, collateral, value, P&L)
   - `lockedCollateral = 0` (no active swaps)

4. **Fee Configuration**:
   - Sets utilization fee bounds (`minUtilFeeWad`, `maxUtilFeeWad`)
   - Configures early exit parameters (discount factor, fee)
   - Sets `feesAdjustable = true` initially

5. **Admin Controls**:
   - All pause flags set to `false` initially
   - `marketOwner = msg.sender` (creator becomes owner)

**Security Considerations**:
- ✅ Validates all input parameters
- ✅ Uses deterministic market ID generation
- ✅ Prevents duplicate market creation
- ✅ Oracle validation before market creation
- ⚠️ **Potential Issue**: No validation of oracle functionality
- ⚠️ **Potential Issue**: No validation of fee parameter relationships
- ⚠️ **Potential Issue**: Market owner field is set but has no special privileges

**Gotchas**:
- Market IDs are deterministic based on parameters + timestamp
- Both markets must be created in same transaction (atomic)
- Oracle must return valid data at creation time
- No validation that `minUtilFeeWad < maxUtilFeeWad`
- No validation that `earlyExitDiscountFactor <= 1e18`
- Market owner field is set but confers no special admin privileges

**Parameter Validation Details**:
- `liquidationThreshold`: Must be > 0 and <= 1e18 (0-100%)
- `swapTerm`: Must be > 0 (duration in seconds)
- `paymentTerm`: Must be > 0 (payment frequency in seconds)
- `rateType`: Must be 0 or 1 (validated in Utils)
- `feeSpread`: Must be > 0
- Oracle addresses: Must be non-zero

### 2. supplyCollateral Function

**Purpose**: Allows both LPs and Buyers to supply collateral to the protocol.

**Function Signature**:
```solidity
function supplyCollateral(bytes32 marketId, uint8 role, uint256 collateralAmount)
```

**How it Works**:

1. **Access Control**: 
   - Checks whitelist for user role (LP or Buyer)
   - Validates market exists and is not paused
   - Uses `canSupplyCollateral` modifier

2. **Token Transfer**:
   - Transfers `collateralAmount` from user to contract using `SafeERC20`
   - Updates rate index via `updateRateIndex(marketId)`

3. **Position Updates**:
   - **For Buyers**: Adds to `globalBuyerBalance[user][swapToken]`
   - **For LPs**: 
     - Calculates shares to mint based on current share price
     - Initial deposit: 1:1 shares to collateral ratio
     - Subsequent deposits: `shares = (collateralAmount * WAD) / sharePrice`
     - Updates pool totals: `totalShares`, `totalCollateral`, `totalValue`

4. **Liquidity Recalculation**:
   - Updates `availableLiquidity` using `SwapFormulas.calculateAvailableLiquidity()`

**Security Considerations**:
- ✅ Uses `SafeERC20` for token transfers
- ✅ Validates user whitelist status
- ✅ Prevents deposits during recent settlements (`noRecentSettlements` modifier)
- ⚠️ **Potential Issue**: Share price calculation could be manipulated if `totalValue` is 0
- ⚠️ **Potential Issue**: No slippage protection for LP deposits
- ⚠️ **Potential Issue**: LPs could enter/leave markets at opportune times to benefit at the expense of other LPs

**Gotchas**:
- `marketId` parameter is unused for buyers (they use global balance)
- Share price calculation returns `WAD` if pool is empty, which could lead to manipulation
- No minimum deposit amount validation

### 3. buySwap Function

**Purpose**: Creates a new interest rate swap position for buyers.

**Function Signature**:
```solidity
function buySwap(bytes32 marketId, uint256 notionalAmount)
```

**How it Works**:

1. **Validation**:
   - Checks market exists and is not paused
   - Validates buyer is whitelisted
   - Ensures sufficient available liquidity

2. **Rate Calculations**:
   - Gets implied base rate from corresponding market: `getBaseRate(correspondingMarketId, notionalAmount)` with fallback to chainlink oracle when oracle address is set.
   - Gets reference rate from Chainlink oracle: `getChainlinkAnswer(market.referenceRateOracle)`
   - Calculates utilization fee based on liquidity consumption
   - Determines swap rate using `calculateSwapRate()`

3. **Collateral Requirements**:
   - Calculates required buyer collateral: `SwapFormulas.calculateBuyerCollateral()`
   - Calculates required LP collateral: `SwapFormulas.calculateLPCollateral()`
   - Validates sufficient buyer collateral and pool collateral

4. **Swap Creation**:
   - Generates unique swap ID using nonce and timestamp
   - Creates `SwapPosition` struct with all swap parameters
   - Updates global tracking mappings

5. **State Updates**:
   - Deducts buyer collateral from `globalBuyerBalance` and adds to `swap.collateralBalance` 
   - Deducts lp collateral from `pool.totalCollateral` and credits `pool.lockedCollateral` 
   - Updates market totals and available liquidity

**Security Considerations**:
- ✅ Validates sufficient collateral before creating swap
- ✅ Uses unique swap ID generation
- ✅ Updates rate indices before calculations
- ⚠️ **Critical Issue**: No slippage protection for swap rates
- ⚠️ **Critical Issue**: Oracle dependency - single point of failure
- ⚠️ **Potential Issue**: `impliedBaseRate` calculation could be manipulated

**Gotchas**:
- Swap rates are calculated at transaction time, not block time
- No protection against front-running rate calculations
- Early exit fees not applied during swap creation
- `correspondingMarketId` must be set correctly for rate calculations

### 4. makePayment Function

**Purpose**: Settles swap obligations and releases collateral for both LPs and buyers.

**Function Signature**:
```solidity
function makePayment(bytes32 marketId) returns (PaymentSettlementResult memory)
```

**How it Works**:

1. **Access Control**:
   - Checks market exists and is not paused
   - Determines if caller is LP or buyer

2. **Rate Index Update**:
   - Calls `market.updateRateIndex()` to accrue floating rate payments

3. **Settlement Logic**:
   - **For Buyers**: Settles their swaps in the specific market
   - **For LPs**: Settles all expired swaps in the market
   - Calls `Utils.settleUserObligations()` for actual settlement

4. **Settlement Process** (in `Utils.settleUserObligations`):
   - Identifies expired/early-exited swaps
   - Calculates floating payment rate using `deriveRateFromIndex()`
   - Computes fixed and floating payments
   - Determines net obligation and who owes whom
   - Handles early exit with discount and fees
   - Updates swap positions and pool state

5. **Collateral Release**:
   - Releases buyer collateral back to `globalBuyerBalance`
   - Releases LP collateral from `pool.lockedCollateral`
   - Updates pool P&L and value

**Security Considerations**:
- ✅ Uses batch processing to prevent gas issues
- ✅ Handles both normal expiry and early exit scenarios
- ✅ Prevents double settlement with `settled` flag
- ⚠️ **Critical Issue**: No protection against MEV attacks on settlement timing
- ⚠️ **Potential Issue**: Complex settlement logic could have edge cases
- ⚠️ **Potential Issue**: Early exit fee calculation could be manipulated

**Gotchas**:
- Settlement can only happen after swap expiry or early exit
- LP settlement affects all swaps in market, not just their own
- Early exit fees are applied regardless of P&L direction
- No protection against settlement front-running

### 5. exitSwapEarly Function

**Purpose**: Allows buyers to exit their swap positions before expiry.

**Function Signature**:
```solidity
function exitSwapEarly(bytes32 marketId, bytes32 swapId)
```

**How it Works**:

1. **Validation**:
   - Checks market exists and early exit is allowed
   - Validates swap exists and belongs to caller
   - Ensures swap is not already settled
   - Verifies swap is not expired

2. **Early Exit Setup**:
   - Sets `swap.earlyExitTimestamp = block.timestamp`
   - Calls `makePayment(marketId)` to trigger settlement

3. **Settlement with Early Exit**:
   - Uses `_calculateEarlyExitSettlement()` in Utils
   - Applies discount factor to remaining payments
   - Adds early exit fee: `(netObligation * market.earlyExitFee) / WAD` to buyer (as only buyer can call `exitSwapEarly`
   - Adds utilization fee for remaining time of the swap to the buyer's payment

**Security Considerations**:
- ✅ Validates swap ownership
- ✅ Prevents double early exit
- ✅ Checks market allows early exit
- ✅ Requires earlyExitSwap to be called after block.timeStamp of swap opening to protect against flash loans
- ⚠️ **Potential Issue**: Low early exit fees could enable gaming while high fees could limit swap purchases
- ⚠️ **Potential Issue**: No protection against early exit front-running

**Gotchas**:
- Early exit fee is applied regardless of P&L direction and only to the buyer's payment obligations
- Discount factor reduces remaining payments but fees still apply
- Early exit timestamp is set to current block, not transaction time
- No partial early exit - must exit entire position
---

# Frontend: Market Allowlist (`packages/nextjs`)

The app only *discovers* markets listed in `packages/nextjs/market_whitelist.json`
(`{ "<chainId>": ["0x<bytes32 market id>", …] }`, ids in any case). Both sides of a pair
(BUY_FIXED and BUY_FLOATING) must be listed together.

- **Enforced by default** everywhere except `/portfolio`. Prod builds (`NEXT_PUBLIC_ENV=prod`)
  enforce it unconditionally; other builds can opt out with the dev-only "Prod Only" toggle
  in the markets filter bar (opt-out persisted per browser as
  `localStorage kairos:prodOnlyMarkets = "false"`). Fail closed: a chain with no entries
  lists no markets.
- **Discovery filter, not a hard block.** `/market/<id>` still renders an off-list market
  reached by direct link, behind the Unknown Market modal (acknowledged once per tab
  session, keyed by chain + id) and a persistent banner. A user's own positions in
  off-list markets stay visible on `/portfolio` (their funds).
- **Where to filter.** Filter once at the data boundary, via `utils/marketWhitelist.ts`:
  `useMarketWhitelist()` for index-aligned `useAllMarketsView` consumers (markets home /
  Earn, which then hand the filtered `markets`/`marketIds` props down to the hero rails and
  ticker; the fix-rate picker) and `useWhitelistedMarketIds()` for surfaces that enumerate
  ids themselves (legacy `/market/list`, `/market/predictions`, `MarketsTableCombined`).
  Server-side code uses the pure `isMarketWhitelisted(chainId, id)`.
- Adding a market to prod = add both pair ids under the chain key and redeploy.

## Early access gate (frontend)

The market page (`/market/[marketId]`) is covered by a non-dismissible "Early Access" modal on the
**prod hostname only** (`kairosswap.com` / `www.kairosswap.com`). dev, previews and localhost never
see it unless a tester opts in. It is "for show", not a security boundary.

- **Endpoint**: `POST /api/early-access` with `{ "code": "KAIROS-XXXX-XXXX" }` → `200 { ok: true }`
  on a match, `401 { ok: false }` otherwise (`400` malformed body, `403` bad origin, `429` after
  ~10 attempts/min/IP). Codes are matched case-insensitively after trimming and dropping whitespace.
- **Codes**: `packages/nextjs/app/api/early-access/codes.ts` (10 static codes). Rotate by editing
  the list and redeploying. The list is never returned to the client.
- **Referral codes as codes**: an existing user's referral code (8 base62 chars, case-sensitive —
  `utils/referralId.ts`) also unlocks, typed bare or pasted as a referral link
  (`https://kairosswap.com?rid=MJK7CPLn` is reduced to `MJK7CPLn` on both client and server). The
  route asks the Kairos API (`GET /referral/:id`, backed by `users.referral_id`) whether the code
  belongs to a wallet that has signed the Terms and answers `200 { ok: true, referralId }`; the
  client stashes the code so the signed Terms attestation records the referral.
- **Referral links pre-fill the modal, never skip it**: a visit carrying `?rid=CODE` (or one on a
  browser where a code was captured earlier — a referral link lands on `/`, and the capture lives
  in localStorage until the wallet's Terms attestation consumes it) opens the modal with that code
  already in the field; the visitor still presses Unlock, which checks it like any typed code. The
  modal never submits on its own, so the gate always asks — a stale stash cannot open the page
  silently. A code the API rejects leaves the modal open with "Invalid code" and the code in the
  field.
- **Code**: `packages/nextjs/utils/earlyAccess.ts` (marker + hostname rule),
  `components/EarlyAccessGate.tsx` (mounted in `app/market/[marketId]/layout.tsx` and
  `app/predict/layout.tsx`),
  `components/EarlyAccessModal.tsx`.

localStorage keys (per browser):

| Key | Value | Meaning |
|---|---|---|
| `kairos:earlyAccess` | ISO timestamp | A code was accepted; never ask again on this browser. |
| `kairos:earlyAccessPreview` | `"true"` | Tester opt-in: show the gate on dev/localhost too. No effect on prod. |
| `kairos_referral_id` | 8-char code | A captured referrer (`?rid=` link or referral code used as access code), awaiting the wallet's signed Terms attestation, which records it and clears the key. |

- **Reset** (see the modal again): `localStorage.removeItem("kairos:earlyAccess")` in the console,
  then reload — an unlock is also remembered in memory for the life of the page.
- **Test off prod**: `localStorage.setItem("kairos:earlyAccessPreview", "true")`, then open any
  `/market/<id>` page. Remove the key to opt back out.
