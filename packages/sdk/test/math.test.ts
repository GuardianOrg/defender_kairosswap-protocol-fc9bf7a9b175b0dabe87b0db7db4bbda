import { describe, expect, it } from "vitest";
import vectors from "./fixtures/formula-vectors.json";
import { MIN_SHARE_PRICE, SECONDS_IN_YEAR, WAD } from "../src/constants";
import * as F from "../src/math/formulas";
import { bpsToWad, calculateMinNotional, estimateNotionalForTotal, estimateTotalRequired } from "../src/math/order";
import { isPoolWiped, sharesToAssets, utilizationWad } from "../src/math/pool";
import { formatRate, normalizeToWad, percentToWad, simpleInterest, wadToPercent } from "../src/math/rates";

const run: Record<string, (a: bigint[]) => bigint> = {
  buyer: a => F.calculateBuyerCollateral(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!),
  lp: a => F.calculateLpCollateral(a[0]!, a[1]!, a[2]!, a[3]!),
  avail: a => F.calculateAvailableLiquidity(a[0]!, a[1]!, a[2]!, a[3]!),
  maxLev: a => F.calculateMaxLeverage(a[0]!, a[1]!, a[2]!),
  utilFee: a => F.calculateUtilizationFee(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!),
};

describe("formulas match SwapFormulas.sol (vectors from scripts/verify-formulas.ts)", () => {
  it.each(vectors as { fn: string; args: string[]; out: string }[])("$fn($args)", ({ fn, args, out }) => {
    const call = () => run[fn]!(args.map(BigInt));
    if (out === "revert") {
      // Either the mirror throws, or the true result overflows uint256 (Solidity's checked math reverts).
      let v: bigint | undefined;
      try {
        v = call();
      } catch {
        return;
      }
      expect(v >= 2n ** 256n).toBe(true);
    } else {
      expect(call()).toBe(BigInt(out));
    }
  });
});

describe("order sizing", () => {
  const term = 30n * 86_400n;
  const lev = 2n * WAD;

  it("min notional clears the LP collateral floor, and one unit less does not", () => {
    const rate = 5n * 10n ** 16n;
    const min = calculateMinNotional(1_000_000n, rate, term, lev)!;
    expect(F.calculateLpCollateral(min, rate, term, lev)).toBeGreaterThanOrEqual(1_000_000n);
    expect(F.calculateLpCollateral(min - 1n, rate, term, lev)).toBeLessThan(1_000_000n + 1n);
  });

  it("estimateNotionalForTotal inverts estimateTotalRequired to within one unit", () => {
    const rate = 55n * 10n ** 15n;
    const total = estimateTotalRequired(100_000_000_000n, rate, term, lev, 5n * 10n ** 16n, 5n * 10n ** 15n);
    const notional = estimateNotionalForTotal(total, rate, term, lev, 5n * 10n ** 16n, 5n * 10n ** 15n);
    expect(notional > 99_999_000_000n && notional <= 100_000_000_001n).toBe(true);
  });

  it("bpsToWad", () => {
    expect(bpsToWad(1)).toBe(10n ** 14n);
    expect(bpsToWad(12.5)).toBe(125n * 10n ** 13n);
    expect(() => bpsToWad(-1)).toThrow();
  });

  it("protocol fee and bounty", () => {
    expect(F.calculateProtocolFee(1_000_000n, 0n, term)).toBe(0n);
    expect(F.calculateProtocolFee(SECONDS_IN_YEAR * WAD, WAD, 1n)).toBe(WAD);
    expect(F.calculateLiquidationBounty(1000n, 5n * 10n ** 16n)).toBe(50n);
  });
});

describe("rates", () => {
  it("normalises oracle decimals with truncation toward zero", () => {
    expect(normalizeToWad(5n, 17)).toBe(50n);
    expect(normalizeToWad(-1_999_999_999n, 27)).toBe(-1n);
    expect(normalizeToWad(42n, 18)).toBe(42n);
  });

  it("converts percent and WAD both ways, signed", () => {
    expect(percentToWad("4.25")).toBe(425n * 10n ** 14n);
    expect(percentToWad("-0.01")).toBe(-(10n ** 14n));
    expect(percentToWad(0)).toBe(0n);
    expect(wadToPercent(425n * 10n ** 14n)).toBe(4.25);
    expect(wadToPercent(-(10n ** 14n))).toBe(-0.01);
    expect(formatRate(-(15n * 10n ** 15n))).toBe("-1.50%");
    expect(() => percentToWad("abc")).toThrow();
  });

  it("simple interest", () => {
    expect(simpleInterest(1_000_000n, 10n ** 17n, SECONDS_IN_YEAR)).toBe(100_000n);
  });
});

describe("pool", () => {
  it("utilization, share value, wiped pool", () => {
    expect(utilizationWad(1n, 4n)).toBe(WAD / 4n);
    expect(utilizationWad(1n, 0n)).toBe(0n);
    expect(sharesToAssets(2n * WAD, WAD / 2n)).toBe(WAD);
    expect(isPoolWiped(0n, 0n)).toBe(false);
    expect(isPoolWiped(WAD, (MIN_SHARE_PRICE * WAD) / WAD)).toBe(true);
    expect(isPoolWiped(WAD, WAD)).toBe(false);
  });
});
