import { describe, expect, it } from "vitest";
import { approveAbi, approveCall } from "../src/contracts/calls";
import { earlyExitMinAmount, supplySlippage, withdrawSlippage } from "../src/contracts/positions";
import { WAD } from "../src/constants";
import { decodeFunctionResult } from "viem";

describe("LP and exit slippage", () => {
  it("withdraw always floors collateral and caps shares, so a partial that turns full is still protected", () => {
    const s = withdrawSlippage({ sharesBurned: 1_000n, amountOut: 10_000n, capApplied: false, effectivePrice: WAD }, 50);
    expect(s.minCollateralOut).toBe(9_950n);
    expect(s.maxSharesToRedeem).toBe(1_005n);
  });

  it("supply and early exit", () => {
    expect(supplySlippage({ sharesOut: 10_000n }).minSharesOut).toBe(9_950n);
    expect(earlyExitMinAmount(10_000n, 100)).toBe(9_900n);
    expect(() => earlyExitMinAmount(10_000n, 20_000)).toThrow(/bps/);
  });
});

describe("approve", () => {
  it("declares no return value, so USDT's empty return data decodes", () => {
    expect(() => decodeFunctionResult({ abi: approveAbi, functionName: "approve", data: "0x" })).not.toThrow();
    const call = approveCall({ token: "0xdAC17F958D2ee523a2206206994597C13D831ec7", spender: "0x0000000000000000000000000000000000000001", amount: 5n });
    expect(call.abi).toBe(approveAbi);
  });
});
