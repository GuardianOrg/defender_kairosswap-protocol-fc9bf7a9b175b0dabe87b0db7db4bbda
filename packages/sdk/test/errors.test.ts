import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { describeError, KAIROS_ERROR_MESSAGES, parseKairosError } from "../src/errors";
import { swapCoreAbi } from "../src/generated/abis";

const reverted = (data: `0x${string}`) =>
  new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({ abi: swapCoreAbi, data, functionName: "buySwap" }),
    { abi: swapCoreAbi, functionName: "buySwap", args: [] },
  );

describe("errors", () => {
  it("decodes a SwapCore custom error by name", () => {
    const err = reverted(encodeErrorResult({ abi: swapCoreAbi, errorName: "E304" }));
    expect(parseKairosError(err)).toEqual({ name: "E304", message: KAIROS_ERROR_MESSAGES.E304 });
    expect(describeError(err)).toMatch(/^E304: Market terminated/);
  });

  it("falls back to the selector table for errors outside the ABI", () => {
    // E513 (total-in cap) is raised inside SwapCore; pretend the ABI lacked it.
    const sel = toFunctionSelector("E513()");
    const err = new ContractFunctionRevertedError({ abi: [], data: sel, functionName: "buySwap" });
    expect(parseKairosError(err)?.name).toBe("E513");
  });

  it("table selectors match their zero-argument names", () => {
    for (const [name] of Object.entries(KAIROS_ERROR_MESSAGES).filter(([n]) => /^E\d{3}$/.test(n))) {
      const err = new ContractFunctionRevertedError({ abi: [], data: toFunctionSelector(`${name}()`), functionName: "x" });
      expect(parseKairosError(err)?.name, name).toBe(name);
    }
  });

  it("returns undefined for non-revert errors", () => {
    expect(parseKairosError(new Error("boom"))).toBeUndefined();
    expect(describeError(new Error("boom"))).toBe("boom");
  });
});
