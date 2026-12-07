import { decodeFunctionData, encodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { buySwapCall, exitSwapEarlyCall, makePaymentCall, withdrawCollateralCall, wrapperSettleCall } from "../src/contracts/calls";
import { getKairosContracts } from "../src/contracts/shared";
import { FULL_EXIT_AMOUNT } from "../src/constants";
import { deployments } from "../src/generated/addresses";

const ID = "0x97CFC9D38D152BB8B35B639D5481D30C9B70AB17F76F1FDDB94055A237BF0587";
const ME = "0x000000000000000000000000000000000000dEaD" as const;

describe("call builders", () => {
  it("target the deployed SwapCore and round-trip through the ABI", () => {
    const call = buySwapCall(1, { marketId: ID, notional: 5n, onBehalfOf: ME, rateBound: -1n, maxMarkup: 0n, maxTotalIn: 9n });
    expect(call.address).toBe(deployments["1"].SwapCore);
    const data = encodeFunctionData(call);
    const decoded = decodeFunctionData({ abi: call.abi, data });
    expect(decoded.functionName).toBe("buySwap");
    expect(decoded.args).toEqual([ID.toLowerCase(), 5n, getAddress(ME), -1n, 0n, 9n]);
  });

  it("encode struct and array arguments", () => {
    const exit = exitSwapEarlyCall(8453, { requests: [{ swapId: ID, minExitAmount: 7n }], onBehalfOf: ME });
    expect(decodeFunctionData({ abi: exit.abi, data: encodeFunctionData(exit) }).args[0]).toEqual([
      { swapId: ID.toLowerCase(), minExitAmount: 7n },
    ]);
    const pay = makePaymentCall(11155111, { swapIds: [ID, ID] });
    expect(pay.address).toBe(deployments["11155111"].SwapCore);
    expect(() => encodeFunctionData(pay)).not.toThrow();
    const w = withdrawCollateralCall(1, {
      marketId: ID,
      amount: FULL_EXIT_AMOUNT,
      onBehalfOf: ME,
      receiver: ME,
      minCollateralOut: 1n,
      maxSharesToRedeem: 0n,
    });
    expect(() => encodeFunctionData(w)).not.toThrow();
  });

  it("settle uses settleBatch for several tokens", () => {
    expect(wrapperSettleCall(1, { tokenIds: [1n] }).functionName).toBe("settle");
    expect(wrapperSettleCall(1, { tokenIds: [1n, 2n] }).functionName).toBe("settleBatch");
  });

  it("reject malformed ids and unsupported chains", () => {
    expect(() => makePaymentCall(1, { swapIds: ["0x1234"] })).toThrow(/swapId/);
    expect(() => getKairosContracts(10)).toThrow(/not deployed on chain 10/);
  });
});
