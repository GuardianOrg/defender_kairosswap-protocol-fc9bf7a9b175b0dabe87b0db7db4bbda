import { describe, expect, it } from "vitest";
import { buildBuySwapArgs, computeSwapQuote, type SwapQuoteInputs } from "../src/contracts/quote";
import { NO_MAX_TOTAL_IN, NO_RATE_BOUND, RateType, WAD } from "../src/constants";
import type { Market } from "../src/types";

const pct = (p: number) => BigInt(Math.round(p * 1e4)) * 10n ** 12n; // percent → WAD
const ID = "0x97cfc9d38d152bb8b35b639d5481d30c9b70ab17f76f1fddb94055a237bf0587" as const;
const TWIN = "0x9c30c90d3ea124db8143387644875426bdfa54fd595fcda987afe70141c60019" as const;

const market = (over: Partial<Market> = {}): Market =>
  ({
    id: ID,
    baseSwapRateOracle: "0x0000000000000000000000000000000000000001",
    referenceRateOracle: "0x0000000000000000000000000000000000000002",
    swapToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    leverageMultiplier: 2n * WAD,
    swapTerm: 30 * 86_400,
    rateType: RateType.BUY_FIXED,
    numBuckets: 30,
    exists: true,
    correspondingMarketId: TWIN,
    pool: { totalShares: 0n, totalCollateral: 0n, lockedCollateral: 0n },
    utilFeeSlopeWad: 0n,
    kinkUtilization: 0n,
    maxKinkFeeWad: 0n,
    earlyExitAllowed: true,
    earlyExitFee: 0n,
    liquidationIncentive: pct(5),
    terminated: false,
    marketOwner: "0x0000000000000000000000000000000000000003",
    bucketInterval: 86_400,
    riskPremiumOracle: "0x0000000000000000000000000000000000000000",
    lpWhitelistEnabled: false,
    minCollateral: 1_000_000n,
    ...over,
  }) as Market;

const inputs = (over: Partial<SwapQuoteInputs> = {}): SwapQuoteInputs => ({
  market: market(),
  notional: 100_000_000_000n, // 100k USDC
  baseRate: pct(5),
  twinBaseRate: pct(4.9),
  utilFee: pct(0.2),
  riskPremium: pct(0.3),
  availableCollateral: 50_000_000_000n,
  protocolFeeRate: pct(0.5),
  blockNumber: 123n,
  ...over,
});

describe("computeSwapQuote", () => {
  it("prices a BUY_FIXED swap the way buySwap does", () => {
    const q = computeSwapQuote(inputs());
    // collateral rate = 5% + 0.2% + 0.3% = 5.5% → × 30/365 → / 2x leverage, both steps ceil
    const rtf = (pct(5.5) * 2_592_000n + 31_536_000n - 1n) / 31_536_000n;
    const collateral = (100_000_000_000n * rtf + 2n * WAD - 1n) / (2n * WAD);
    expect(q.buyerCollateral).toBe(collateral);
    expect(q.liquidationBounty).toBe((collateral * pct(5)) / WAD);
    expect(q.protocolFee).toBe((100_000_000_000n * pct(0.5) * 2_592_000n) / (31_536_000n * WAD));
    expect(q.totalRequired).toBe(q.buyerCollateral + q.liquidationBounty + q.protocolFee);
    expect(q.fixedRate).toBe(pct(5.5));
    expect(q.collateralBaseRate).toBe(pct(5));
    expect(q.exceedsLiquidity).toBe(false);
    expect(q.belowMinimum).toBe(false);
    expect(q.minNotional).toBeNull();
  });

  it("sizes collateral off the twin's base rate when its magnitude is larger", () => {
    const q = computeSwapQuote(inputs({ twinBaseRate: -pct(7) }));
    expect(q.collateralBaseRate).toBe(-pct(7));
    const own = computeSwapQuote(inputs({ twinBaseRate: undefined }));
    expect(q.buyerCollateral).toBeGreaterThan(own.buyerCollateral);
    // LP backing and capacity stay on the market's own rate
    expect(q.lpCollateral).toBe(own.lpCollateral);
    expect(q.availableLiquidity).toBe(own.availableLiquidity);
  });

  it("flags capacity and dust gates", () => {
    expect(computeSwapQuote(inputs({ availableCollateral: 10n })).exceedsLiquidity).toBe(true);
    // E404: at notional = availableLiquidity the double-ceiled LP backing can exceed free collateral.
    const free = 1_000_000_007n;
    const cap = computeSwapQuote(inputs({ availableCollateral: free })).availableLiquidity;
    const atCap = computeSwapQuote(inputs({ availableCollateral: free, notional: cap }));
    expect(atCap.exceedsLiquidity).toBe(atCap.lpCollateral > free);
    const dust = computeSwapQuote(inputs({ notional: 1_000_000n }));
    expect(dust.belowMinimum).toBe(true);
    expect(dust.minNotional).not.toBeNull();
    // the suggested minimum clears the LP-side gate
    const atMin = computeSwapQuote(inputs({ notional: dust.minNotional! }));
    expect(atMin.lpCollateral).toBeGreaterThanOrEqual(1_000_000n);
  });

  it("reports the base rate as the fixed rate received on BUY_FLOATING", () => {
    const q = computeSwapQuote(inputs({ market: market({ rateType: RateType.BUY_FLOATING }) }));
    expect(q.fixedRate).toBe(pct(5));
  });
});

describe("buildBuySwapArgs", () => {
  const owner = "0x000000000000000000000000000000000000dEaD" as const;

  it("BUY_FIXED: caps swapRate, no markup bound, pads total-in", () => {
    const q = computeSwapQuote(inputs());
    const a = buildBuySwapArgs(q, { onBehalfOf: owner });
    expect(a.rateBound).toBe(pct(5.5) + 10n * 10n ** 14n);
    expect(a.maxMarkup).toBe(0n);
    expect(a.maxTotalIn).toBe((q.totalRequired * (WAD + 50n * 10n ** 14n)) / WAD);
    expect(a.approvalAmount).toBe(a.maxTotalIn);
  });

  it("BUY_FLOATING: floors the base rate and bounds the markup", () => {
    const q = computeSwapQuote(inputs({ market: market({ rateType: RateType.BUY_FLOATING }) }));
    const a = buildBuySwapArgs(q, { onBehalfOf: owner, slippage: { rateBps: 20, markupBps: 5 } });
    expect(a.rateBound).toBe(pct(5) - 20n * 10n ** 14n);
    expect(a.maxMarkup).toBe(pct(0.5) + 5n * 10n ** 14n);
  });

  it("a zero-tolerance markup bound on a zero markup is 1 wei, never the 0 'off' sentinel", () => {
    const q = computeSwapQuote(
      inputs({ market: market({ rateType: RateType.BUY_FLOATING }), utilFee: 0n, riskPremium: 0n }),
    );
    expect(buildBuySwapArgs(q, { onBehalfOf: owner, slippage: { markupBps: 0 } }).maxMarkup).toBe(1n);
  });

  it("null disables a bound with the contract's sentinel; approval falls back to the exact total", () => {
    const q = computeSwapQuote(inputs());
    const a = buildBuySwapArgs(q, { onBehalfOf: owner, slippage: { rateBps: null, totalInBps: null } });
    expect(a.rateBound).toBe(NO_RATE_BOUND);
    expect(a.maxTotalIn).toBe(NO_MAX_TOTAL_IN);
    expect(a.approvalAmount).toBe(q.totalRequired);
  });

  it("refuses quotes buySwap would reject", () => {
    expect(() => buildBuySwapArgs(computeSwapQuote(inputs({ availableCollateral: 0n })), { onBehalfOf: owner })).toThrow(/E508/);
    expect(() => buildBuySwapArgs(computeSwapQuote(inputs({ notional: 1_000n })), { onBehalfOf: owner })).toThrow(/E503/);
  });
});
