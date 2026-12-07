import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

type Cfg = {
  eventType: string;
  severity: "critical" | "warn" | "info";
  skip?: (a: any) => boolean;
  build: (a: any) => { title: string; facts: Array<[string, string]>; details: Record<string, unknown> };
};

const eventType = (name: string) => `orderBook:${name}`;

/** RateOrderBook / FundingRateOrderBook owner setters, pause and ownership changes, on the books'
 *  governance sources (watchlist.ts). Rates and widths are raw WAD values. */
export function registerOrderBookGovernance(contractName: string, chain: string) {
  if (!RULE_FLAGS.orderBooks) return;

  const setters: Record<string, Cfg> = {
    FeesSet: {
      eventType: eventType("feesSet"),
      severity: "warn",
      build: (a) => ({
        title: "Order Book Fees Set",
        facts: [["Taker Fee Rate", a.takerFeeRate.toString()], ["Maker Rebate Rate", a.makerRebateRate.toString()]],
        details: { takerFeeRate: a.takerFeeRate.toString(), makerRebateRate: a.makerRebateRate.toString() },
      }),
    },
    MaxOpenInterestSet: {
      eventType: eventType("maxOpenInterestSet"),
      severity: "warn",
      build: (a) => ({
        title: "Order Book Max Open Interest Set",
        facts: [["Max Open Interest", a.maxOpenInterest.toString()]],
        details: { maxOpenInterest: a.maxOpenInterest.toString() },
      }),
    },
    SeriesOpenInterestRaised: {
      eventType: eventType("seriesOpenInterestRaised"),
      severity: "warn",
      build: (a) => ({
        title: "Order Book Series Open Interest Raised",
        facts: [["Expiry", new Date(Number(a.expiry) * 1000).toISOString()], ["Max Open Interest", a.maxOpenInterest.toString()]],
        details: { expiry: Number(a.expiry), maxOpenInterest: a.maxOpenInterest.toString() },
      }),
    },
    MaxTotalCollateralSet: {
      eventType: eventType("maxTotalCollateralSet"),
      severity: "warn",
      build: (a) => ({
        title: "Order Book Max Total Collateral Set",
        facts: [["Max Total Collateral", a.maxTotalCollateral.toString()]],
        details: { maxTotalCollateral: a.maxTotalCollateral.toString() },
      }),
    },
    BandHalfWidthSet: {
      eventType: eventType("bandHalfWidthSet"),
      severity: "warn",
      build: (a) => ({
        title: "Order Book Band Half-Width Set (applies to new series)",
        facts: [["Band Half-Width", a.bandHalfWidth.toString()]],
        details: { bandHalfWidth: a.bandHalfWidth.toString() },
      }),
    },
    TreasurySet: {
      eventType: eventType("treasurySet"),
      severity: "critical",
      build: (a) => ({
        title: "Order Book Treasury Changed",
        facts: [["Treasury", addr(a.treasury)]],
        details: { treasury: addr(a.treasury) },
      }),
    },
    Paused: {
      eventType: eventType("paused"),
      severity: "critical",
      build: () => ({ title: "Order Book PAUSED", facts: [], details: {} }),
    },
    Unpaused: {
      eventType: eventType("unpaused"),
      severity: "warn",
      build: () => ({ title: "Order Book Unpaused", facts: [], details: {} }),
    },
    OwnershipTransferStarted: {
      eventType: eventType("ownershipTransferStarted"),
      severity: "critical",
      build: (a) => ({
        title: "Order Book Ownership Transfer Started",
        facts: [["Current", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
    OwnershipTransferred: {
      eventType: eventType("ownershipTransferred"),
      severity: "critical",
      // The constructor row: renounceOwnership is disabled, so only a deploy has a zero previous owner.
      skip: (a) => addr(a.previousOwner) === ZERO_ADDRESS,
      build: (a) => ({
        title: "Order Book Ownership Transferred",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
  };

  for (const [eventName, cfg] of Object.entries(setters)) {
    safeOn(
      `${contractName}:${eventName}`,
      withErrorLogging(`stress:${contractName}:${eventName}`, async ({ event, context }: any) => {
        if (cfg.skip?.(event.args)) return;
        const built = cfg.build(event.args);
        const book = addr(event.log.address);
        await sendStressAlert(context, {
          chain,
          eventType: cfg.eventType,
          title: built.title,
          severity: cfg.severity,
          facts: [...built.facts, ["Book", book]],
          blockNumber: event.block.number,
          logIndex: event.log.logIndex ?? 0,
          timestamp: Number(event.block.timestamp),
          details: { ...built.details, contract: contractName, book },
        });
      }),
      "detector",
    );
  }
}

/** A series whose settlement left the normal path, on the books' Krystals sources (src/rateOrderBook.ts
 *  indexes Finalized there). A fallback settlement means the index source gave no reading for the expiry
 *  within the book's 7-day grace, so the series settled on an extrapolation. A clamp means the index left
 *  the band fixed at opening, so payoffs were capped at its edge. */
export function registerOrderBookSettlement(contractName: string, chain: string) {
  if (!RULE_FLAGS.orderBooks) return;

  safeOn(
    `${contractName}:Finalized`,
    withErrorLogging(`stress:${contractName}:Finalized`, async ({ event, context }: any) => {
      const { expiry, rawIndex, settlementIndex, fallbackUsed } = event.args;
      const clamped = rawIndex !== settlementIndex;
      if (!fallbackUsed && !clamped) return;
      const book = addr(event.log.address);
      await sendStressAlert(context, {
        chain,
        eventType: eventType(fallbackUsed ? "fallbackSettlement" : "clampedSettlement"),
        title: fallbackUsed
          ? "Order Book Series Settled on Fallback Index (no oracle reading for 7 days)"
          : "Order Book Series Settled at Band Edge (index left the band)",
        severity: fallbackUsed ? "critical" : "warn",
        facts: [
          ["Book", book],
          ["Expiry", new Date(Number(expiry) * 1000).toISOString()],
          ["Raw Index", rawIndex.toString()],
          ["Settlement Index", settlementIndex.toString()],
          ...(fallbackUsed && clamped ? ([["Clamped", "true"]] as Array<[string, string]>) : []),
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: {
          contract: contractName,
          book,
          expiry: Number(expiry),
          rawIndex: rawIndex.toString(),
          settlementIndex: settlementIndex.toString(),
          fallbackUsed,
          clamped,
        },
      });
    }),
    "detector",
  );
}
