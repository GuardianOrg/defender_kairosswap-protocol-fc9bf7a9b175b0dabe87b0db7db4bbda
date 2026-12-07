import { index, onchainTable } from "ponder";

// ─── Base-only tables (unchanged) ────────────────────────────────────────────

export const swapCreated = onchainTable(
  "swap_created",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.hex().notNull(),
    swapId: t.hex(),
    buyer: t.hex().notNull(),
    notionalAmount: t.bigint().notNull(),
    buyerCollateral: t.bigint().notNull(),
    poolCollateralBacking: t.bigint().notNull(),
    swapRate: t.bigint(),
    baseRate: t.bigint(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    buyerIdx: index().on(table.buyer),
  }),
);

export const paymentSettled = onchainTable(
  "payment_settled",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.hex().notNull(),
    swapId: t.hex(),
    onBehalfOf: t.hex(),
    caller: t.hex(),
    buyerCollateralReleased: t.bigint(),
    lpCollateralReleased: t.bigint(),
    amountSettled: t.bigint(),
    totalPaymentsMade: t.bigint(),
    netRecipient: t.integer(),
    floatingPayment: t.bigint(),
    fixedPayment: t.bigint(),
    collateralBalance: t.bigint(),
    earlyExitTimestamp: t.bigint(),
    liquidated: t.boolean(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    onBehalfOfIdx: index().on(table.onBehalfOf),
  }),
);

// ─── Unified swaps entity (Sepolia + Hardhat) ───────────────────────────────

export const swaps = onchainTable(
  "swaps",
  (t) => ({
    id: t.text().primaryKey(), // ${chain}-${swapId}
    swapId: t.text().notNull(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    token: t.text().notNull(),

    // Current owner: SwapCreated.onBehalfOf, then overwritten by every
    // SwapTransferred. While a position is wrapped this is the
    // SwapPositionWrapper contract, not a user — anything describing the
    // purchase itself wants `originalBuyer`.
    buyer: t.text().notNull(),
    // The address that opened the position. Never mutated after SwapCreated.
    originalBuyer: t.text().notNull(),

    // From SwapCreated event
    caller: t.text().notNull(),
    notionalAmount: t.text().notNull(),
    buyerCollateral: t.text().notNull(),
    poolCollateralBacking: t.text().notNull(),
    swapRate: t.text().notNull(),
    baseRate: t.text().notNull(),
    entryTimestamp: t.integer().notNull(),
    entryFloatingIndex: t.text().notNull(),
    utilFee: t.text().notNull(),
    riskPremium: t.text().notNull(),
    swapTerm: t.integer().notNull(),
    rateType: t.integer().notNull(),
    protocolFee: t.text().notNull(),
    liquidationBounty: t.text().notNull(),
    createdBlockNumber: t.text().notNull(),
    createdTimestamp: t.integer().notNull(),
    createdTxHash: t.hex().notNull(),

    // Status
    status: t.text().notNull(), // "open" | "expired" | "earlyExit" | "liquidated"

    // From SwapClosed event (null until closed)
    closureType: t.integer(),
    buyerCollateralReleased: t.text(),
    lpCollateralReleased: t.text(),
    amountSettled: t.text(),
    totalPaymentsMade: t.text(),
    netRecipient: t.integer(),
    floatingPayment: t.text(),
    fixedPayment: t.text(),
    earlyExitFee: t.text(),
    floatingRate: t.text(), // annualized WAD, signed — realized floating rate over the period
    // Signed realized net settlement transfer (buyer perspective), in swap token decimals:
    // + = pool→buyer, − = buyer→pool, 0 = no net transfer. |netSettlement| == amountSettled.
    netSettlement: t.text(),
    // Tokens transferred to the liquidator, in swap token decimals. 0 for non-liquidation
    // closures. Buyer-side liquidation: the prefunded bounty. Pool-side liquidation: the
    // incentive carved from the gross LP backing (lpCollateralReleased - amountSettled),
    // so the pool's GROSS outflow is amountSettled + liquidatorReward.
    liquidatorReward: t.text(),
    closedBlockNumber: t.text(),
    closedTimestamp: t.integer(),
    // Pool share price at the moment the swap closed (WAD). Captured via on-chain
    // getPoolSharePrice read inside the SwapClosed handler — gives us a non-LP-event
    // share-price observation on every value-moving event, so the daily chart
    // reflects settlement P&L, not just LP supply/withdraw moments.
    closeSharePrice: t.text(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    buyerIdx: index().on(table.buyer),
    marketIdIdx: index().on(table.marketId),
    statusIdx: index().on(table.status),
    swapIdIdx: index().on(table.swapId),
    // Composite indexes matching the hot query shapes so filter + ORDER BY is a
    // single index range scan instead of a filter-then-sort:
    //   frontend useSwaps: where {chain|buyer} orderBy createdTimestamp desc
    //   keeper fetchOpenSwaps: where {chain, status: "open"} orderBy entryTimestamp asc
    // Address text columns (buyer) are stored as written by the handlers — not
    // auto-lowercased — so a lookup only hits the index when the caller
    // lowercases too (the frontend and handlers do). Behaviour is unchanged here.
    chainCreatedIdx: index().on(table.chain, table.createdTimestamp),
    buyerCreatedIdx: index().on(table.buyer, table.createdTimestamp),
    chainStatusEntryIdx: index().on(table.chain, table.status, table.entryTimestamp),
  }),
);

// ─── New event collections (Sepolia + Hardhat) ──────────────────────────────

export const collateralSupplied = onchainTable(
  "collateral_supplied",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    token: t.text().notNull(),
    onBehalfOf: t.text().notNull(),
    caller: t.text().notNull(),
    amount: t.text().notNull(),
    sharesMinted: t.text().notNull(),
    sharePrice: t.text().notNull(),
    entryPrice: t.text().notNull(),
    vestEndTimestamp: t.integer().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    onBehalfOfIdx: index().on(table.onBehalfOf),
    marketIdIdx: index().on(table.marketId),
    // (chain, marketId, timestamp): frontend LP-event lists order by timestamp,
    // and the stress-monitor rules (lpInflow / lpExodus / concentrationBuy) run
    // SUM(amount) over (chain, marketId) within a timestamp window on EVERY
    // event — this turns those into index range scans.
    chainMarketTsIdx: index().on(table.chain, table.marketId, table.timestamp),
  }),
);

export const collateralTokenWithdrawn = onchainTable(
  "collateral_token_withdrawn",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    token: t.text().notNull(),
    onBehalfOf: t.text().notNull(),
    caller: t.text().notNull(),
    receiver: t.text().notNull(),
    amount: t.text().notNull(),
    sharesRedeemed: t.text().notNull(),
    sharePrice: t.text().notNull(),
    capApplied: t.boolean().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    onBehalfOfIdx: index().on(table.onBehalfOf),
    marketIdIdx: index().on(table.marketId),
    // See collateralSupplied.chainMarketTsIdx — same query shapes (frontend
    // timestamp ordering + per-event stress-rule window sums).
    chainMarketTsIdx: index().on(table.chain, table.marketId, table.timestamp),
  }),
);

export const swapLiquidated = onchainTable(
  "swap_liquidated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    swapId: t.text().notNull(),
    token: t.text().notNull(),
    liquidatedParty: t.text().notNull(),
    buyerLiquidated: t.boolean().notNull(),
    poolLiquidated: t.boolean().notNull(),
    collateralTransferred: t.text().notNull(),
    liquidator: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
    // Pool share price right after the liquidation (WAD).
    sharePrice: t.text(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
    swapIdIdx: index().on(table.swapId),
    liquidatorIdx: index().on(table.liquidator),
    // Frontend useLiquidations orders by timestamp; the liquidationRate stress
    // rule does COUNT(*) over (chain, marketId, timestamp >= window) per event.
    chainMarketTsIdx: index().on(table.chain, table.marketId, table.timestamp),
  }),
);

// Settlement-vesting reserve bookings. `earlyExit` / `liquidation` rows come from
// EarlyExitValueVested / LiquidationValueVested: `amount` was diverted into the
// market's vesting reserve and decays linearly to zero at `dripEnd` (a later
// booking re-bases the schedule, so the latest row's dripEnd is the market's
// current horizon). `clipped` rows come from SettlementVestingClipped: `amount`
// is what was booked and `clipped` the excess the solvency clamp refused.
// This table is the off-chain source for the drip window — the on-chain
// VestingReserve struct deliberately has no getter (only the decayed scalar
// `vestingOutstanding` is exposed).
export const vestingReserveEvent = onchainTable(
  "vesting_reserve_event",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    swapId: t.text().notNull(),
    kind: t.text().notNull(), // "earlyExit" | "liquidation" | "clipped"
    amount: t.text().notNull(), // booked into the reserve (token decimals)
    clipped: t.text(), // clipped rows only: excess refused by the solvency clamp
    dripEnd: t.integer(), // earlyExit/liquidation rows only: vest horizon (unix)
    isLiquidation: t.boolean(), // clipped rows only: which settlement route clipped
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
    swapIdIdx: index().on(table.swapId),
    // Frontend useVestingReserveEvents: where {chain, marketId} orderBy timestamp desc.
    chainMarketTsIdx: index().on(table.chain, table.marketId, table.timestamp),
  }),
);

export const swapTransferred = onchainTable(
  "swap_transferred",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    swapId: t.text().notNull(),
    previousOwner: t.text().notNull(),
    newOwner: t.text().notNull(),
    caller: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    previousOwnerIdx: index().on(table.previousOwner),
    newOwnerIdx: index().on(table.newOwner),
  }),
);

export const protocolFeeCollected = onchainTable(
  "protocol_fee_collected",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    buyer: t.text().notNull(),
    feeAmount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

// ─── SwapCore fee events ───────────────────────────────────────────────────

export const creatorFeeCollected = onchainTable(
  "creator_fee_collected",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    creator: t.text().notNull(),
    feeAmount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
    creatorIdx: index().on(table.creator),
  }),
);

export const marketCreationFeeCollected = onchainTable(
  "market_creation_fee_collected",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    fixedMarketId: t.text().notNull(),
    floatingMarketId: t.text().notNull(),
    creator: t.text().notNull(),
    feeToken: t.text().notNull(),
    feeAmount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    creatorIdx: index().on(table.creator),
  }),
);

// MarketCreationFeeForegone — the multisig could NOT receive the creation fee
// (e.g. blacklist, ETH rejection) so it was refunded to the creator rather
// than reverting market creation. A failed-transfer incident, not a waiver
// policy. Field mirror of marketCreationFeeCollected.
export const marketCreationFeeForegone = onchainTable(
  "market_creation_fee_foregone",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    fixedMarketId: t.text().notNull(),
    floatingMarketId: t.text().notNull(),
    creator: t.text().notNull(),
    feeToken: t.text().notNull(),
    feeAmount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    creatorIdx: index().on(table.creator),
  }),
);

// ─── SwapCore governance events ────────────────────────────────────────────

export const authorizationSet = onchainTable(
  "authorization_set",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    authorizer: t.text().notNull(),
    authorized: t.text().notNull(),
    isAuthorized: t.boolean().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    authorizerIdx: index().on(table.authorizer),
    authorizedIdx: index().on(table.authorized),
  }),
);

export const marketAdminChange = onchainTable(
  "market_admin_change",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    controlType: t.text().notNull(),
    isPaused: t.boolean().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

// Protocol-wide pause/unpause. Only the legacy Base SwapCore emits this —
// current contracts removed the global admin surface (per-market controls +
// Admin.sol replace it).
export const globalAdminChange = onchainTable(
  "global_admin_change",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    controlType: t.text().notNull(),
    isPaused: t.boolean().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
  }),
);

export const marketOwnerChanged = onchainTable(
  "market_owner_changed",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    newOwner: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const marketOwnershipTransferStarted = onchainTable(
  "market_ownership_transfer_started",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    currentOwner: t.text().notNull(),
    newOwner: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const marketLpWhitelistUpdated = onchainTable(
  "market_lp_whitelist_updated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    lp: t.text().notNull(),
    isWhitelisted: t.boolean().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
    lpIdx: index().on(table.lp),
  }),
);

// ─── SwapCore escrow events ────────────────────────────────────────────────

export const buyerTransferFailed = onchainTable(
  "buyer_transfer_failed",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    swapId: t.text().notNull(),
    recipient: t.text().notNull(),
    amount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    recipientIdx: index().on(table.recipient),
  }),
);

export const escrowClaimed = onchainTable(
  "escrow_claimed",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    swapId: t.text().notNull(),
    token: t.text().notNull(),
    recipient: t.text().notNull(),
    caller: t.text().notNull(),
    amount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    recipientIdx: index().on(table.recipient),
  }),
);

export const poolCollateralZeroed = onchainTable(
  "pool_collateral_zeroed",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

// ─── Ownership events (shared across all Ownable2Step contracts) ───────────

export const ownershipTransferStarted = onchainTable(
  "ownership_transfer_started",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    contract: t.text().notNull(), // "SwapCore" | "Admin" | "KairosOracle" | "FixedRatePricingOracle"
    contractAddress: t.text().notNull(),
    previousOwner: t.text().notNull(),
    newOwner: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    contractIdx: index().on(table.contract),
  }),
);

export const ownershipTransferred = onchainTable(
  "ownership_transferred",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    contract: t.text().notNull(),
    contractAddress: t.text().notNull(),
    previousOwner: t.text().notNull(),
    newOwner: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    contractIdx: index().on(table.contract),
  }),
);

// ─── Market event collections (raw event logs) ─────────────────────────────

export const marketCreated = onchainTable(
  "market_created",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    creator: t.text().notNull(),
    referenceRateOracle: t.text().notNull(),
    baseSwapRateOracle: t.text().notNull(),
    swapToken: t.text().notNull(),
    leverageMultiplier: t.text().notNull(),
    swapTerm: t.integer().notNull(),
    rateType: t.integer().notNull(),
    correspondingMarketId: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const marketConfigured = onchainTable(
  "market_configured",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    numBuckets: t.text().notNull(),
    bucketInterval: t.text().notNull(),
    utilFeeSlopeWad: t.text().notNull(),
    kinkUtilization: t.text().notNull(),
    maxKinkFeeWad: t.text().notNull(),
    earlyExitFee: t.text().notNull(),
    liquidationIncentive: t.text().notNull(),
    riskPremiumOracle: t.text().notNull(),
    lpWhitelistEnabled: t.boolean().notNull(),
    marketOwner: t.text().notNull(),
    minCollateral: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

// ─── Admin contract governance events ──────────────────────────────────────
//
// All Admin-contract governance/config-change events (immediate "*Changed" and
// timelock "*Queued"/"*Cancelled" variants) share one table. Ponder caps a
// schema at 100 tables (the Postgres LISTEN/NOTIFY 8 KB payload budget), so
// per-event tables for this purely audit-log data are consolidated here behind
// an `eventType` discriminator. Generic value slots are populated per event and
// left null when not applicable. Nothing queries these by individual table.
export const adminGovernanceEvent = onchainTable(
  "admin_governance_event",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    // Admin contract event name, e.g. "ProtocolFeeRateChanged", "MarketCreationFeeQueued".
    eventType: t.text().notNull(),
    // Emitting Admin contract address (lowercased), for traceability across redeploys.
    adminAddress: t.text().notNull(),
    // Numeric value slots: oldRate/oldShare/oldAmount/oldValue, newRate/newShare/newAmount/newValue.
    oldValue: t.text(),
    newValue: t.text(),
    // Address value slots: oldMultisig/oldToken, newMultisig/newToken/newOwner.
    oldAddress: t.text(),
    newAddress: t.text(),
    // Timelock activation time for "*Queued" events; null otherwise.
    activationTime: t.text(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    eventTypeIdx: index().on(table.eventType),
  }),
);

// SwapStoreGovernor governance events, consolidated into one table (same
// pattern as adminGovernanceEvent), discriminated by `eventType` = event name.
// Address slots cover implementations / owners / guardians; `activationTime`
// is set for the "*Queued" timelock events; `generation` only for
// ImplementationActivated.
export const governorEvent = onchainTable(
  "governor_event",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    eventType: t.text().notNull(),
    governorAddress: t.text().notNull(),
    oldAddress: t.text(),
    newAddress: t.text(),
    activationTime: t.text(),
    generation: t.text(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    eventTypeIdx: index().on(table.eventType),
  }),
);

// ─── SwapCore fee-foregone + index-clamp events ────────────────────────────

export const protocolFeeForegone = onchainTable(
  "protocol_fee_foregone",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    payer: t.text().notNull(),
    amount: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const indexClamped = onchainTable(
  "index_clamped",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracle: t.text().notNull(),
    reported: t.text().notNull(),
    floor: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleIdx: index().on(table.oracle),
  }),
);

// ExpiryIndexExtrapolated — a swap settled past the settlement grace period on
// an EXTRAPOLATED oracle index (the update retry failed on a guaranteed gas
// budget, i.e. the reference oracle is genuinely dead). Side effect on-chain:
// the market is terminated for new swaps. One row per affected swap.
export const expiryIndexExtrapolated = onchainTable(
  "expiry_index_extrapolated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    swapId: t.text().notNull(),
    marketId: t.text(), // looked up from the swap record; null if not indexed
    oracle: t.text().notNull(),
    expiryTime: t.integer().notNull(),
    lastUpdate: t.integer().notNull(), // last real oracle observation (unix)
    expiryIndex: t.text().notNull(), // extrapolated index used for settlement (RAY)
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    oracleIdx: index().on(table.oracle),
  }),
);

// ─── KairosOracle events ───────────────────────────────────────────────────
// ─── FixedRatePricingOracle events ─────────────────────────────────────────
// ─── RiskRateOracle events ─────────────────────────────────────────────────

export const riskPremiumPosted = onchainTable(
  "risk_premium_posted",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    tenorSeconds: t.text().notNull(),
    upRate: t.text().notNull(),
    loRate: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
    tenorIdx: index().on(table.tenorSeconds),
  }),
);

// Oracle governance events consolidated behind an `eventType` discriminator.
// Same rationale as adminGovernanceEvent: keeps the schema under Ponder's
// 100-table cap. Covers the pausability-revoke lifecycle, Paused/Unpaused,
// the timelocked config setters (MaxAge / MinUpdateInterval / TenorBuckets),
// and the tenor wrapper's RequiredTenorsUpdated (oracleAddress is then the
// wrapper). Value slots are generic: queued/activated values land in
// oldValue/newValue (tenor arrays comma-joined); cancelled values in newValue.
export const oracleGovernanceEvent = onchainTable(
  "oracle_governance_event",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    // e.g. "PausabilityRevoked", "Paused", "MaxAgeChangeQueued", "TenorBucketsUpdated".
    eventType: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    oldValue: t.text(),
    newValue: t.text(),
    activationTime: t.text(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    eventTypeIdx: index().on(table.eventType),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

// ─── Vault & Adapter Factory tables ────────────────────────────────────────

export const vaultCreated = onchainTable(
  "vault_created",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    owner: t.hex().notNull(),
    asset: t.hex().notNull(),
    salt: t.hex().notNull(),
    vaultAddress: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    ownerIdx: index().on(table.owner),
    vaultAddressIdx: index().on(table.vaultAddress),
  }),
);

// ─── Buyer Adapter operational events ──────────────────────────────────────

export const adapterSwapBought = onchainTable(
  "adapter_swap_bought",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    marketId: t.hex().notNull(),
    swapId: t.hex().notNull(),
    notionalAmount: t.bigint().notNull(),
    tokensConsumed: t.bigint().notNull(),
    collateralAllocated: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
    swapIdIdx: index().on(table.swapId),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const adapterPaymentMade = onchainTable(
  "adapter_payment_made",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    swapId: t.hex().notNull(),
    collateralReleased: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
    swapIdIdx: index().on(table.swapId),
  }),
);

export const adapterSwapRemoved = onchainTable(
  "adapter_swap_removed",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    marketId: t.hex().notNull(),
    swapId: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
    swapIdIdx: index().on(table.swapId),
  }),
);

// ─── Market Adapter (LP) operational events ────────────────────────────────

export const adapterAllocated = onchainTable(
  "adapter_allocated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    marketId: t.hex().notNull(),
    assets: t.bigint().notNull(),
    sharesReceived: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const adapterDeallocated = onchainTable(
  "adapter_deallocated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    marketId: t.hex().notNull(),
    assets: t.bigint().notNull(),
    sharesBurned: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
    marketIdIdx: index().on(table.marketId),
  }),
);

export const adapterSwept = onchainTable(
  "adapter_swept",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    adapter: t.hex().notNull(),
    adapterType: t.text().notNull(), // "buyer" | "market"
    amount: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    adapterIdx: index().on(table.adapter),
  }),
);

// ─── Vault & Adapter Factory tables ────────────────────────────────────────

export const adapterCreated = onchainTable(
  "adapter_created",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    vault: t.hex().notNull(),
    adapter: t.hex().notNull(),
    asset: t.hex().notNull(),
    marketId: t.hex().notNull(),
    adapterType: t.text().notNull(), // "buyer" | "market"
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    vaultIdx: index().on(table.vault),
    adapterIdx: index().on(table.adapter),
    marketIdIdx: index().on(table.marketId),
  }),
);

// ─── Protocol metrics aggregation tables ──────────────────────────────────────

// Per-chain counts (token-agnostic) — singleton per chain
export const protocolMetrics = onchainTable(
  "protocol_metrics",
  (t) => ({
    id: t.text().primaryKey(), // chain name: "base" | "sepolia" | "hardhat"
    totalSwaps: t.bigint().notNull(),
    activeSwaps: t.bigint().notNull(),
    marketsCount: t.bigint().notNull(),
    totalLiquidations: t.bigint().notNull(),
    earlyExitCount: t.bigint().notNull(),
    // USD metrics (aggregated across all tokens, priced at event time)
    openInterestUsd: t.real().notNull(),
    totalVolumeUsd: t.real().notNull(),
    weightedVolumeUsd: t.real().notNull(),
    totalSettlementVolumeUsd: t.real().notNull(),
    totalProtocolFeesUsd: t.real().notNull(),
    totalCreatorFeesUsd: t.real().notNull(),
    totalCreationFeesUsd: t.real().notNull(), // market creation fees delivered to the multisig
    totalLpDepositedUsd: t.real().notNull(),
    totalLpWithdrawnUsd: t.real().notNull(),
    liquidationVolumeUsd: t.real().notNull(),
    lastUpdatedTimestamp: t.integer().notNull(),
  }),
);

// Per-chain-per-token amounts — any ERC20 can be collateral
export const tokenMetrics = onchainTable(
  "token_metrics",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${tokenAddress}"
    chain: t.text().notNull(),
    token: t.text().notNull(),
    totalVolume: t.bigint().notNull(),
    openInterest: t.bigint().notNull(),
    totalProtocolFees: t.bigint().notNull(),
    totalCreatorFees: t.bigint().notNull(),
    totalLpDeposited: t.bigint().notNull(),
    totalLpWithdrawn: t.bigint().notNull(),
    totalEarlyExitFees: t.bigint().notNull(),
    totalSettlementVolume: t.bigint().notNull(),
    liquidationVolume: t.bigint().notNull(),
    lockedCollateral: t.bigint().notNull(),
    weightedVolume: t.bigint().notNull(),
    decimals: t.integer().notNull(),
    lastUpdatedTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    tokenIdx: index().on(table.token),
  }),
);

// Track unique addresses for dedup — existence = counted
export const uniqueUser = onchainTable(
  "unique_user",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${type}-${address}"
    chain: t.text().notNull(),
    userType: t.text().notNull(), // "buyer" | "lp"
    address: t.text().notNull(),
    firstSeenTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    typeIdx: index().on(table.userType),
    chainTypeIdx: index().on(table.chain, table.userType),
  }),
);

// Fast per-market lookup populated from MarketCreated. Carries the immutable
// market params we need inside settlement handlers (leverage, term, rateType)
// so the SwapClosed path can decompose accruals without an extra on-chain
// read or a slow scan of the marketCreated event-log table.
export const marketToken = onchainTable(
  "market_token",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${marketId}"
    token: t.text().notNull(),
    decimals: t.integer().notNull(),
    leverageMultiplier: t.text(), // WAD; nullable for rows backfilled before this field existed
    swapTerm: t.integer(), // seconds; nullable for same reason
    rateType: t.integer(), // 0 = BUY_FIXED, 1 = BUY_FLOATING
  }),
);

// ─── Daily snapshot tables (absolute running totals at end of each day) ─────

export const protocolMetricsDaily = onchainTable(
  "protocol_metrics_daily",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${dayTimestamp}"
    chain: t.text().notNull(),
    dayTimestamp: t.integer().notNull(),
    totalSwaps: t.bigint().notNull(),
    activeSwaps: t.bigint().notNull(),
    marketsCount: t.bigint().notNull(),
    totalLiquidations: t.bigint().notNull(),
    earlyExitCount: t.bigint().notNull(),
    uniqueBuyers: t.bigint().notNull(),
    uniqueLps: t.bigint().notNull(),
    // USD metrics (snapshot of protocolMetrics USD values at end of day)
    openInterestUsd: t.real().notNull(),
    totalVolumeUsd: t.real().notNull(),
    weightedVolumeUsd: t.real().notNull(),
    totalSettlementVolumeUsd: t.real().notNull(),
    totalProtocolFeesUsd: t.real().notNull(),
    totalCreatorFeesUsd: t.real().notNull(),
    totalCreationFeesUsd: t.real().notNull(), // market creation fees delivered to the multisig
    totalLpDepositedUsd: t.real().notNull(),
    totalLpWithdrawnUsd: t.real().notNull(),
    liquidationVolumeUsd: t.real().notNull(),
    lastUpdatedTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainDayIdx: index().on(table.chain, table.dayTimestamp),
    dayIdx: index().on(table.dayTimestamp),
  }),
);

// Per-market-per-day attribution of LP returns. Each row decomposes the sum of
// swap settlements that closed that day into its drivers:
//   utilFeeAccrued        — utilFee × notional × term / (leverage × YEAR), always ≥ 0
//   riskPremiumAccrued    — riskPremium × notional × term / (leverage × YEAR), always ≥ 0
//   ratePnlAccrued        — ±(baseRate − floatingRate) × notional × term / (leverage × YEAR),
//                            signed; sign flipped for BUY_FLOATING. Positive = pool gain.
//   earlyExitFeeAccrued   — sum of earlyExitFee emitted on the SwapClosed event, ≥ 0
// Bigints are in token decimals; USD fields are computed at write-time via the
// same DeFiLlama price cache used by the rest of the indexer.
//
// Caveat: numbers are theoretical (rate × term math). For underwater settlements
// where buyer collateral was exhausted (`collateralZeroed`), the actual cashflow
// to the pool may be less. Compare against the swap row's `amountSettled` to
// detect those cases.
export const marketMetricsDaily = onchainTable(
  "market_metrics_daily",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${marketId}-${dayTimestamp}"
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    dayTimestamp: t.integer().notNull(),
    // Swap opens (from SwapCreated). Volume mirrors the indexer's token-level
    // pattern: raw notional AND duration-weighted (annualized) notional, both
    // in token decimals and USD.
    swapsOpened: t.integer().notNull(),
    volumeOpened: t.bigint().notNull(),
    volumeOpenedUsd: t.real().notNull(),
    weightedVolumeOpened: t.bigint().notNull(), // notional × swapTerm / YEAR
    weightedVolumeOpenedUsd: t.real().notNull(),
    // Swap settlements (from SwapClosed). Decomposed into the four return
    // drivers — see header comment above the table.
    utilFeeAccrued: t.bigint().notNull(),
    riskPremiumAccrued: t.bigint().notNull(),
    ratePnlAccrued: t.bigint().notNull(), // signed
    earlyExitFeeAccrued: t.bigint().notNull(),
    utilFeeAccruedUsd: t.real().notNull(),
    riskPremiumAccruedUsd: t.real().notNull(),
    ratePnlAccruedUsd: t.real().notNull(), // signed
    earlyExitFeeAccruedUsd: t.real().notNull(),
    settlementsCount: t.integer().notNull(),
    earlyExitsCount: t.integer().notNull(),
    // Unique buyers that interacted with this market today. Counted via
    // dedup table `uniqueMarketUserDaily` — first SwapCreated per
    // (chain, marketId, buyer, day) increments this.
    uniqueBuyers: t.integer().notNull(),
    // Liquidations that fired against this market today (count + token-amount
    // sum from `collateralTransferred`).
    liquidationsCount: t.integer().notNull(),
    liquidationVolume: t.bigint().notNull(),
    liquidationVolumeUsd: t.real().notNull(),
    decimals: t.integer().notNull(),
    lastUpdatedTimestamp: t.integer().notNull(),
    // ── Snapshot fields ─ overwritten on every value-moving event. "Last
    // write wins" semantics combined with chronological event processing
    // means these capture the day's close.
    //
    // sharePrice              — pool LP share price (WAD, informational fair midpoint)
    // mintPrice / burnPrice   — the transactable prices (WAD): what supplyCollateral
    //                           mints at / withdrawCollateral burns at (pre per-LP cap).
    //                           Null on chains whose deployed SwapCore predates
    //                           getPoolMintAndBurnPrice (legacy Base).
    // vestingOutstanding      — still-withheld settlement vesting (token decimals).
    //                           0 is a real observation (no reserve); null = unreadable.
    // poolTotalCollateral     — pool.totalCollateral (token decimals)
    // poolTotalCollateralUsd  — same in USD at the time of last update
    // utilization             — pool.lockedCollateral / pool.totalCollateral, 0..1
    sharePrice: t.text(),
    mintPrice: t.text(),
    burnPrice: t.text(),
    vestingOutstanding: t.bigint(),
    poolTotalCollateral: t.bigint(),
    poolTotalCollateralUsd: t.real(),
    utilization: t.real(),
  }),
  (table) => ({
    chainMarketDayIdx: index().on(table.chain, table.marketId, table.dayTimestamp),
    chainMarketIdx: index().on(table.chain, table.marketId),
    dayIdx: index().on(table.dayTimestamp),
  }),
);

export const tokenMetricsDaily = onchainTable(
  "token_metrics_daily",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${token}-${dayTimestamp}"
    chain: t.text().notNull(),
    token: t.text().notNull(),
    dayTimestamp: t.integer().notNull(),
    totalVolume: t.bigint().notNull(),
    openInterest: t.bigint().notNull(),
    totalProtocolFees: t.bigint().notNull(),
    totalCreatorFees: t.bigint().notNull(),
    totalLpDeposited: t.bigint().notNull(),
    totalLpWithdrawn: t.bigint().notNull(),
    totalEarlyExitFees: t.bigint().notNull(),
    totalSettlementVolume: t.bigint().notNull(),
    liquidationVolume: t.bigint().notNull(),
    lockedCollateral: t.bigint().notNull(),
    weightedVolume: t.bigint().notNull(),
    decimals: t.integer().notNull(),
    lastUpdatedTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainTokenDayIdx: index().on(table.chain, table.token, table.dayTimestamp),
    chainDayIdx: index().on(table.chain, table.dayTimestamp),
    dayIdx: index().on(table.dayTimestamp),
  }),
);

export const uniqueUserDaily = onchainTable(
  "unique_user_daily",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${userType}-${address}-${dayTimestamp}"
    chain: t.text().notNull(),
    userType: t.text().notNull(),
    address: t.text().notNull(),
    dayTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainTypeDayIdx: index().on(table.chain, table.userType, table.dayTimestamp),
  }),
);

// Per-market dedup for unique buyers each UTC day. Existence of a row =
// counted on `marketMetricsDaily.uniqueBuyers`. Mirrors `uniqueUserDaily`
// but keyed by market instead of role.
export const uniqueMarketUserDaily = onchainTable(
  "unique_market_user_daily",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${marketId}-${address}-${dayTimestamp}"
    chain: t.text().notNull(),
    marketId: t.text().notNull(),
    address: t.text().notNull(),
    dayTimestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainMarketDayIdx: index().on(table.chain, table.marketId, table.dayTimestamp),
  }),
);

// ─── Stress event detections (Slack alert audit + dedup) ──────────────────

export const stressEventDetected = onchainTable(
  "stress_event_detected",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${eventType}-${marketId|'protocol'}-${blockNumber}-${logIndex}"
    chain: t.text().notNull(),
    eventType: t.text().notNull(),
    marketId: t.text(),
    severity: t.text().notNull(), // "critical" | "warn" | "info"
    details: t.jsonb().notNull(),
    blockNumber: t.text().notNull(),
    detectedAt: t.integer().notNull(),
  }),
  (table) => ({
    dedupIdx: index().on(table.chain, table.eventType, table.marketId, table.detectedAt),
    chainIdx: index().on(table.chain),
    typeIdx: index().on(table.eventType),
  }),
);

// ─── BaseUpgradableOracleWrapper governance events ─────────────────────────
// Shared schema across all 3 concrete wrapper kinds (Rate, Tenor, Cumulative).
// `kind` discriminates without needing a registry join. `oracleAddress` is the
// wrapper, not its downstream.

export const wrapperDownstreamQueued = onchainTable(
  "wrapper_downstream_queued",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(), // "Rate" | "Tenor" | "Cumulative"
    newDownstream: t.text().notNull(),
    activationTime: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

// Constructor emits DownstreamActivated(0x0, _downstream) so the genesis
// downstream wiring is always row 1 of a wrapper's history.
export const wrapperDownstreamActivated = onchainTable(
  "wrapper_downstream_activated",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    oldDownstream: t.text().notNull(),
    newDownstream: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperDownstreamCancelled = onchainTable(
  "wrapper_downstream_cancelled",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    cancelledDownstream: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperEmergencyCutoffEngaged = onchainTable(
  "wrapper_emergency_cutoff_engaged",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperEmergencyCutoffReleased = onchainTable(
  "wrapper_emergency_cutoff_released",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperEmergencyCutoffLockedPermanent = onchainTable(
  "wrapper_emergency_cutoff_locked_permanent",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperRenounceUpgradabilityQueued = onchainTable(
  "wrapper_renounce_upgradability_queued",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    activationTime: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperUpgradabilityRenounced = onchainTable(
  "wrapper_upgradability_renounced",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

export const wrapperRenounceUpgradabilityCancelled = onchainTable(
  "wrapper_renounce_upgradability_cancelled",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    oracleAddress: t.text().notNull(),
    kind: t.text().notNull(),
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    oracleAddressIdx: index().on(table.oracleAddress),
  }),
);

// ─── Token price snapshots (from DeFiLlama) ────────────────────────────────

export const tokenPriceSnapshot = onchainTable(
  "token_price_snapshot",
  (t) => ({
    id: t.text().primaryKey(), // "${chain}-${token}"
    chain: t.text().notNull(),
    token: t.text().notNull(),
    priceUsd: t.real().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainTokenIdx: index().on(table.chain, table.token),
  }),
);

// ─── KairosKrystals (KTK) — Base ─────────────────────────────────────────────
// ERC20 reward token. Tables track running balances per holder, append-only
// transfer/mint history, the approved-minter set, and singleton stats so the
// frontend can answer "list holders / get balances / current state" without
// scanning history.

export const krystalHolder = onchainTable(
  "krystal_holder",
  (t) => ({
    address: t.hex().primaryKey(),
    balance: t.bigint().notNull(),
    firstSeenBlock: t.bigint().notNull(),
    firstSeenAt: t.integer().notNull(),
    lastUpdatedBlock: t.bigint().notNull(),
    lastUpdatedAt: t.integer().notNull(),
  }),
  (table) => ({
    balanceIdx: index().on(table.balance),
  }),
);

export const krystalStats = onchainTable("krystal_stats", (t) => ({
  // Singleton row, id always "global".
  id: t.text().primaryKey(),
  totalSupply: t.bigint().notNull(),
  holderCount: t.integer().notNull(),
  transferCount: t.integer().notNull(),
  mintCount: t.integer().notNull(),
  burnCount: t.integer().notNull(),
  transfersEnabled: t.boolean().notNull(),
  mintingEnabled: t.boolean().notNull(),
  paused: t.boolean().notNull(),
  lastUpdatedBlock: t.bigint().notNull(),
  lastUpdatedAt: t.integer().notNull(),
}));

export const krystalMinter = onchainTable("krystal_minter", (t) => ({
  address: t.hex().primaryKey(),
  isApproved: t.boolean().notNull(),
  addedBlock: t.bigint(),
  addedAt: t.integer(),
  removedBlock: t.bigint(),
  removedAt: t.integer(),
}));

export const krystalMint = onchainTable(
  "krystal_mint",
  (t) => ({
    id: t.text().primaryKey(), // ${txHash}-${logIndex}
    to: t.hex().notNull(),
    amount: t.bigint().notNull(),
    reason: t.text().notNull(),
    isBatch: t.boolean().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    toIdx: index().on(table.to),
    timestampIdx: index().on(table.timestamp),
  }),
);

export const krystalTransfer = onchainTable(
  "krystal_transfer",
  (t) => ({
    id: t.text().primaryKey(),
    from: t.hex().notNull(),
    to: t.hex().notNull(),
    amount: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    fromIdx: index().on(table.from),
    toIdx: index().on(table.to),
    timestampIdx: index().on(table.timestamp),
  }),
);

// ─── RateOrderBook — Base and Sepolia ────────────────────────────────────────
// Append-only history of every book's series, collateral flows and fills, so the
// krystals lambda can rebuild each account's collateral and position per series.
// `book` is the lowercased contract address, which also tells the chain apart (no
// chain column); amounts are collateral-token units.

export const orderBookSeries = onchainTable(
  "order_book_series",
  (t) => ({
    id: t.text().primaryKey(), // `${book}-${expiry}`
    book: t.hex().notNull(),
    expiry: t.integer().notNull(),
    openedAt: t.integer().notNull(),
    indexOpen: t.bigint().notNull(),
    indexLo: t.bigint().notNull(),
    indexHi: t.bigint().notNull(),
    // Set by Finalized.
    settlementIndex: t.bigint(),
    finalizedAt: t.integer(),
  }),
  (table) => ({
    bookIdx: index().on(table.book),
  }),
);

export const orderBookCollateral = onchainTable(
  "order_book_collateral",
  (t) => ({
    id: t.text().primaryKey(), // event id
    book: t.hex().notNull(),
    expiry: t.integer().notNull(),
    account: t.hex().notNull(),
    kind: t.text().notNull(), // "deposit" | "withdraw" | "claim"
    amount: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    bookIdx: index().on(table.book),
    accountIdx: index().on(table.account),
    timestampIdx: index().on(table.timestamp),
  }),
);

export const orderBookFill = onchainTable(
  "order_book_fill",
  (t) => ({
    id: t.text().primaryKey(), // event id
    book: t.hex().notNull(),
    expiry: t.integer().notNull(),
    orderId: t.bigint().notNull(),
    maker: t.hex().notNull(),
    taker: t.hex().notNull(),
    makerSide: t.integer().notNull(), // 0 = PAY_FIXED, 1 = RECEIVE_FIXED
    tick: t.integer().notNull(),
    notional: t.bigint().notNull(),
    indexAtFill: t.bigint().notNull(),
    fixedLeg: t.bigint().notNull(),
    indexUnits: t.bigint().notNull(),
    fee: t.bigint().notNull(), // taker pays, out of its collateral
    rebate: t.bigint().notNull(), // maker receives, into its collateral
    blockNumber: t.bigint().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    bookIdx: index().on(table.book),
    makerIdx: index().on(table.maker),
    takerIdx: index().on(table.taker),
    timestampIdx: index().on(table.timestamp),
  }),
);

// Every order resting on a book now, as the book holds it: placed by OrderPlaced, shrunk by each
// Filled (its notional and released losses), gone once filled whole or cancelled. The Predict cards
// and the order book page list a series' orders from here instead of scanning its logs. `id` is
// `${book}-${orderId}` (order ids are per book).
export const orderBookOrder = onchainTable(
  "order_book_order",
  (t) => ({
    id: t.text().primaryKey(),
    book: t.hex().notNull(),
    expiry: t.integer().notNull(),
    orderId: t.bigint().notNull(),
    owner: t.hex().notNull(),
    side: t.integer().notNull(), // 0 = PAY_FIXED, 1 = RECEIVE_FIXED
    tick: t.integer().notNull(),
    goodTill: t.bigint().notNull(), // 0 = good until the series ends
    remaining: t.bigint().notNull(),
    lossLo: t.bigint().notNull(),
    lossHi: t.bigint().notNull(),
    placedAt: t.integer().notNull(),
  }),
  (table) => ({
    seriesIdx: index().on(table.book, table.expiry),
  }),
);

// ─── SwapPositionWrapper (ERC-721 wrapper over buyer swap positions) ────────

// Append-only log of wrapper lifecycle events. `Transfer` rows cover only
// holder-to-holder moves — mint/burn transfers are skipped because they
// duplicate PositionWrapped / PositionUnwrapped / PositionRedeemed.
export const wrappedPositionEvent = onchainTable(
  "wrapped_position_event",
  (t) => ({
    id: t.text().primaryKey(),
    chain: t.text().notNull(),
    // "PositionWrapped" | "PositionUnwrapped" | "PositionSettled" | "PositionRedeemed" | "Transfer"
    eventType: t.text().notNull(),
    tokenId: t.text().notNull(),
    swapId: t.text().notNull(),
    owner: t.text(), // wrap/unwrap owner, redeem holder, transfer recipient; null on PositionSettled
    from: t.text(), // Transfer rows only: previous holder
    amount: t.text(), // PositionSettled / PositionRedeemed rows only (token decimals)
    blockNumber: t.text().notNull(),
    timestamp: t.integer().notNull(),
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    tokenIdIdx: index().on(table.tokenId),
    swapIdIdx: index().on(table.swapId),
  }),
);

// Current state per wrapped position. While wrapped, `swaps.buyer` is the
// wrapper contract — `currentOwner` here is the beneficial owner (NFT holder),
// so portfolio queries must join through this table for wrapped swaps.
// tokenIds are monotonic and never reused (_nextTokenId++), so rows are
// insert-once and closed in place.
export const wrappedPosition = onchainTable(
  "wrapped_position",
  (t) => ({
    id: t.text().primaryKey(), // `${chain}-${tokenId}`
    chain: t.text().notNull(),
    tokenId: t.text().notNull(),
    swapId: t.text().notNull(),
    currentOwner: t.text().notNull(),
    status: t.text().notNull(), // "active" | "unwrapped" | "redeemed"
    // PositionSettled fired (exactly once per token): expiry proceeds credited
    // and claimable via redeem().
    settled: t.boolean().notNull(),
    settledAmount: t.text(),
    wrappedAt: t.integer().notNull(),
    closedAt: t.integer(),
    blockNumber: t.text().notNull(), // last state-change block
    timestamp: t.integer().notNull(), // last state-change time
  }),
  (table) => ({
    chainIdx: index().on(table.chain),
    swapIdIdx: index().on(table.swapId),
    ownerIdx: index().on(table.currentOwner),
    statusIdx: index().on(table.status),
  }),
);

// ─── KairosSwapMarketplace (secondary market for wrapped positions) ──────────
// The exchange app (kairosswap/exchange) reads its order book, history and stats from
// these three tables. `marketplace` is the lowercased contract address, so a redeployed
// marketplace keeps its own rows. Amounts are payment-token base units.

// Each wrapper token's latest listing. A relist overwrites the row and clears the fill
// fields, so the row always describes the token's current or most recent listing.
export const marketplaceListing = onchainTable(
  "marketplace_listing",
  (t) => ({
    id: t.text().primaryKey(), // `${chain}-${marketplace}-${tokenId}`
    chain: t.text().notNull(),
    marketplace: t.hex().notNull(),
    tokenId: t.bigint().notNull(),
    swapId: t.hex().notNull(),
    marketId: t.hex().notNull(),
    seller: t.hex().notNull(),
    paymentToken: t.hex().notNull(),
    mode: t.integer().notNull(), // 0 = MARKET, 1 = PREMIUM_BPS, 2 = FIXED_OFFSET
    param: t.bigint().notNull(), // signed: premium bps, or a fixed offset in payment-token units
    floorPrice: t.bigint().notNull(),
    expiresAt: t.bigint().notNull(), // listing TTL, unix seconds
    feeBps: t.integer().notNull(), // snapshotted when listed
    status: t.text().notNull(), // "active" | "filled" | "cancelled" | "stale"
    // ListingCreated's event id as a number. Ponder event ids are 75-digit checkpoints
    // that sort chronologically within a chain, so this orders and pages the book by
    // listing time (bigint, so GraphQL offers `_lt`).
    createdId: t.bigint().notNull(),
    createdBlock: t.bigint().notNull(),
    createdTimestamp: t.integer().notNull(),
    // The position's fixed terms, copied from `swaps` when listed so the book can be
    // range-filtered without a core read. Null when the position is not in `swaps`.
    expiry: t.bigint(), // entryTimestamp + swapTerm
    quotedRate: t.bigint(), // WAD: baseRate on a BUY_FLOATING market, swapRate otherwise
    notional: t.bigint(),
    notionalWad: t.bigint(), // notional at 18 decimals, so one bound filters markets of any token
    // Set by MarketplaceFeeForegone, which the contract emits just before ListingFilled.
    fillFeeForegone: t.bigint(),
    // Set by ListingFilled.
    buyer: t.hex(),
    fillPrice: t.bigint(),
    fillFmv: t.bigint(),
    fillFee: t.bigint(), // at feeBps; protocol revenue is fillFee - fillFeeForegone
    closedTimestamp: t.integer(), // filled, cancelled or delisted
  }),
  (table) => ({
    bookIdx: index().on(table.chain, table.marketplace, table.status, table.createdId),
    sellerIdx: index().on(table.seller),
    marketIdIdx: index().on(table.marketId),
  }),
);

// Running totals per (marketplace, market). Marketplace-wide stats are sums over a
// marketplace's rows; each market has one payment token, its swap token.
export const marketplaceMarket = onchainTable(
  "marketplace_market",
  (t) => ({
    id: t.text().primaryKey(), // `${chain}-${marketplace}-${marketId}`
    chain: t.text().notNull(),
    marketplace: t.hex().notNull(),
    marketId: t.hex().notNull(),
    paymentToken: t.hex().notNull(),
    // Null when symbol() could not be read, or the market is not in market_token; retried on the next listing.
    paymentSymbol: t.text(),
    paymentDecimals: t.integer(),
    activeListings: t.integer().notNull(),
    fills: t.integer().notNull(),
    volume: t.bigint().notNull(), // sum of fill prices
    feesCollected: t.bigint().notNull(), // protocol revenue: fees minus fees foregone
    feesForegone: t.bigint().notNull(), // fees paid back to sellers because they could not be delivered
    // The latest fill. lastSaleId is its event id as a number.
    lastSaleId: t.bigint(),
    lastSaleTokenId: t.bigint(),
    lastSalePrice: t.bigint(),
    lastSaleFmv: t.bigint(),
    lastSaleBlock: t.bigint(),
    lastSaleTimestamp: t.integer(),
  }),
  (table) => ({
    marketplaceIdx: index().on(table.chain, table.marketplace),
  }),
);

// Append-only tape of every marketplace event. Each row carries its listing's swap,
// market, seller and payment token, so a history page needs no join. `seller` is the
// seller of the listing the event acted on; a stale delist's caller is in `caller`.
export const marketplaceEvent = onchainTable(
  "marketplace_event",
  (t) => ({
    // The event id as a number: chronological within a chain, and bigint so the tape can
    // be paged with `id_lt`.
    id: t.bigint().primaryKey(),
    chain: t.text().notNull(),
    marketplace: t.hex().notNull(),
    // "Created" | "Updated" | "Cancelled" | "StaleDelist" | "Filled" | "FeeForegone"
    eventType: t.text().notNull(),
    tokenId: t.bigint().notNull(),
    swapId: t.hex().notNull(),
    marketId: t.hex().notNull(),
    seller: t.hex().notNull(),
    paymentToken: t.hex().notNull(),
    feeBps: t.integer(), // Created
    mode: t.integer(), // Created, Updated, Filled
    param: t.bigint(), // Created, Updated
    floorPrice: t.bigint(), // Created, Updated
    expiresAt: t.bigint(), // Created, Updated
    caller: t.hex(), // Cancelled, StaleDelist
    buyer: t.hex(), // Filled
    price: t.bigint(), // Filled
    fmv: t.bigint(), // Filled
    fee: t.bigint(), // Filled
    feeForegone: t.bigint(), // Filled: the part of `fee` paid to the seller; FeeForegone: the amount
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    marketplaceIdx: index().on(table.chain, table.marketplace),
    tokenIdIdx: index().on(table.tokenId),
    sellerIdx: index().on(table.seller),
    buyerIdx: index().on(table.buyer),
    timestampIdx: index().on(table.timestamp),
  }),
);
