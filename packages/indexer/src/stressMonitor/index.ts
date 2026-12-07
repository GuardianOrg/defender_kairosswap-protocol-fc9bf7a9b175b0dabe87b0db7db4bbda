/**
 * Stress event Slack notifier. Registers detector handlers alongside the
 * data-insert handlers in swapCore.ts / admin.ts / oracle.ts.
 *
 * Wiring: this file is auto-discovered by Ponder's src/** glob and self-registers
 * on import via the `registerStressMonitor()` call at the bottom. `safeOn`
 * silently skips contracts not present in ponder.config.ts and events not in
 * the contract's ABI, so rule registrations are safe to apply broadly.
 */

import { watchSources, wrapperWatchKind } from "../../watchlist";
import { ORDER_BOOK_SOURCES } from "../lib/orderBookSources";
import { registerAdminChanges } from "./rules/adminChanges";
import { registerBaseRateOracleAlerts } from "./rules/baseRateOracles";
import { registerConcentrationBuy } from "./rules/concentrationBuy";
import { registerExpiryExtrapolated } from "./rules/expiryExtrapolated";
import { registerFundingFeedAlerts } from "./rules/fundingFeeds";
import { registerGovernorGovernance } from "./rules/governorGovernance";
import { registerLiquidationRate } from "./rules/liquidationRate";
import { registerLpExodus } from "./rules/lpExodus";
import { registerLpInflow } from "./rules/lpInflow";
import { registerMarketSetters } from "./rules/marketSetters";
import { registerOrderBookGovernance, registerOrderBookSettlement } from "./rules/orderBooks";
import { registerOracleSetters, registerProtocolSetters } from "./rules/protocolSetters";
import { registerPoolZeroed } from "./rules/poolZeroed";
import { registerSharePriceFloor } from "./rules/sharePriceFloor";
import { registerWrapperGovernance } from "./rules/wrapperGovernance";

/** All SwapCore-family contracts. Rules register against each; `safeOn` silently
 *  skips events not declared in a given contract's ABI, so legacy deployments
 *  (e.g. the Base SwapCore that only emits SwapCreated/PaymentSettled) auto-opt-out
 *  of detailed event rules without any per-contract bookkeeping here. New SwapCore
 *  deployments only need to be added to ponder.config.ts — the stress monitor
 *  picks up whichever events the new ABI declares. */
const SWAP_CORE_SOURCES: Array<{ contract: string; chain: string }> = [
  { contract: "SwapCore", chain: "base" },
  { contract: "SwapCoreSepolia", chain: "sepolia" },
  { contract: "SwapCoreMainnet", chain: "mainnet" },
  { contract: "SwapCoreHardhat", chain: "hardhat" },
];

/** Admin contract — separate deployment per chain. */
const ADMIN_SOURCES: Array<{ contract: string; chain: string }> = [
  { contract: "AdminSepolia", chain: "sepolia" },
  { contract: "AdminBase", chain: "base" },
  { contract: "AdminMainnet", chain: "mainnet" },
  { contract: "AdminHardhat", chain: "hardhat" },
];

function registerStressMonitor(): void {
  for (const { contract, chain } of SWAP_CORE_SOURCES) {
    registerLpExodus(contract, chain);
    registerLpInflow(contract, chain);
    registerPoolZeroed(contract, chain);
    registerSharePriceFloor(contract, chain);
    registerLiquidationRate(contract, chain);
    registerConcentrationBuy(contract, chain);
    registerAdminChanges(contract, chain);
    registerMarketSetters(contract, chain);
    registerExpiryExtrapolated(contract, chain);
  }

  for (const { contract, chain } of ADMIN_SOURCES) {
    registerProtocolSetters(contract, chain);
  }

  // SwapStoreGovernor — upgrade authority.
  for (const { contract, chain } of [
    { contract: "SwapStoreGovernorBase", chain: "base" },
    { contract: "SwapStoreGovernorSepolia", chain: "sepolia" },
    { contract: "SwapStoreGovernorMainnet", chain: "mainnet" },
    { contract: "SwapStoreGovernorHardhat", chain: "hardhat" },
  ]) {
    registerGovernorGovernance(contract, chain);
  }

  // The listed markets' oracles and the books' index sources (watchlist.ts), plus the local chain's.
  // RiskRateOracle inherits BaseTimelockedOracle: signer/rate-bounds/max-rate-change setters.
  for (const { name, chain } of watchSources("RiskRateOracle")) registerOracleSetters(name, chain);
  registerOracleSetters("RiskRateOracleHardhat", "hardhat");

  // BaseUpgradableOracleWrapper — the Rate / Tenor / SidedPremium kinds share the same governance events.
  // The former Cumulative kind is not indexed — never deployed, and forbidden in front of index
  // reference rates (audit finding).
  for (const kind of ["Rate", "Tenor", "SidedPremium"] as const) {
    for (const { name, chain } of watchSources(wrapperWatchKind(kind))) registerWrapperGovernance(name, kind, chain);
    registerWrapperGovernance(`${wrapperWatchKind(kind)}Hardhat`, kind, "hardhat");
  }

  for (const { name, chain } of watchSources("BaseRateOracle")) registerBaseRateOracleAlerts(name, chain);
  for (const { name, chain } of watchSources("CreFundingFeed")) registerFundingFeedAlerts(name, chain);
  for (const { name, chain } of watchSources("OrderBook")) registerOrderBookGovernance(name, chain);
  for (const { contract, chain } of ORDER_BOOK_SOURCES) registerOrderBookSettlement(contract, chain);
}

// Self-register on import — Ponder discovers handlers at module load time.
registerStressMonitor();
