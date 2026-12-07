import {
  type Abi,
  type Address,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import { describe, expect, it } from "vitest";
import { createKairosClient } from "../src/client";
import { computeSwapQuote } from "../src/contracts/quote";
import { rateOracleAbi } from "../src/contracts/shared";
import { RateType, WAD } from "../src/constants";
import { adminAbi, swapCoreAbi, swapPositionWrapperAbi, viewsAbi } from "../src/generated/abis";
import { deployments } from "../src/generated/addresses";
import type { Market } from "../src/types";

const pct = (p: number) => BigInt(Math.round(p * 1e4)) * 10n ** 12n;
const ID = "0x97cfc9d38d152bb8b35b639d5481d30c9b70ab17f76f1fddb94055a237bf0587" as const;
const TWIN = "0x9c30c90d3ea124db8143387644875426bdfa54fd595fcda987afe70141c60019" as const;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as const;
const BASE_ORACLE = "0x00000000000000000000000000000000000000b1" as const;
const TWIN_ORACLE = "0x00000000000000000000000000000000000000b2" as const;
const PREMIUM_ORACLE = "0x00000000000000000000000000000000000000c1" as const;
const ME = "0x000000000000000000000000000000000000dEaD" as const;
const tenorAbi = [
  {
    type: "function",
    name: "getRateByTenor",
    stateMutability: "view",
    inputs: [{ name: "t", type: "uint256" }],
    outputs: [
      { name: "rate", type: "int256" },
      { name: "isValid", type: "bool" },
    ],
  },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

const struct = (over: Partial<Market>) => ({
  baseSwapRateOracle: BASE_ORACLE,
  referenceRateOracle: "0x00000000000000000000000000000000000000a1" as Address,
  swapToken: USDT as Address,
  leverageMultiplier: 2n * WAD,
  swapTerm: 30 * 86_400,
  rateType: RateType.BUY_FIXED as number,
  numBuckets: 30,
  exists: true,
  correspondingMarketId: TWIN as Hex,
  pool: { totalShares: 10n ** 12n, totalCollateral: 10n ** 12n, lockedCollateral: 0n },
  utilFeeSlopeWad: 0n,
  kinkUtilization: 0n,
  maxKinkFeeWad: 0n,
  earlyExitAllowed: true,
  earlyExitFee: 0n,
  liquidationIncentive: pct(5),
  terminated: false,
  marketOwner: ME as Address,
  bucketInterval: 86_400,
  riskPremiumOracle: PREMIUM_ORACLE as Address,
  lpWhitelistEnabled: false,
  minCollateral: 1_000_000n,
  ...over,
});
const MARKETS: Record<string, ReturnType<typeof struct>> = {
  [ID]: struct({}),
  [TWIN]: struct({ rateType: RateType.BUY_FLOATING, correspondingMarketId: ID, baseSwapRateOracle: TWIN_ORACLE }),
};

/** A JSON-RPC endpoint that answers eth_call from the ABIs, recording what was asked. */
function fakeChain(state: { allowance: bigint; convention?: number; baseRate?: bigint; settled?: boolean; escrow?: bigint }) {
  const calls: string[] = [];
  const handlers: Record<string, { abi: Abi; fn: (name: string, args: readonly unknown[]) => unknown }> = {
    [deployments["1"].Views.toLowerCase()]: {
      abi: viewsAbi,
      fn: (name, args) => {
        if (name === "viewMarkets") return [(args[0] as Hex[]).map(id => MARKETS[id])]; // one array output: wrapped
        if (name === "getBaseRate") return state.baseRate ?? pct(5);
        if (name === "previewUtilizationFee") return pct(0.2);
        throw new Error(`unexpected Views.${name}`);
      },
    },
    [deployments["1"].SwapCore.toLowerCase()]: {
      abi: swapCoreAbi,
      fn: name => {
        if (name === "totalLPAvailableCollateral") return 10n ** 12n;
        if (name === "escrowedCollateral") return state.escrow ?? 0n;
        if (name === "getOracleIndexData") return [10n ** 27n, 0n, state.convention ?? 0, 0n];
        throw new Error(`unexpected SwapCore.${name}`);
      },
    },
    [deployments["1"].SwapPositionWrapper.toLowerCase()]: {
      abi: swapPositionWrapperAbi,
      fn: () => [ID, ID, 1n, 1n, 1n, 1n, state.settled ?? true],
    },
    [deployments["1"].Admin.toLowerCase()]: { abi: adminAbi, fn: () => pct(0.5) },
    [TWIN_ORACLE]: { abi: tenorAbi, fn: name => (name === "decimals" ? 27 : [pct(-6) * 10n ** 9n, true]) },
    [PREMIUM_ORACLE]: { abi: rateOracleAbi, fn: name => (name === "decimals" ? 18 : [pct(0.3), true]) },
    [USDT.toLowerCase()]: { abi: erc20Abi, fn: () => state.allowance },
  };
  const transport = custom({
    async request({ method, params }) {
      if (method === "eth_chainId") return "0x1";
      if (method === "eth_blockNumber") return "0x64";
      if (method !== "eth_call") throw new Error(`unexpected ${method}`);
      const { to, data } = (params as [{ to: string; data: Hex }, string])[0];
      const h = handlers[to.toLowerCase()];
      if (!h) throw new Error(`no contract at ${to}`);
      const { functionName, args } = decodeFunctionData({ abi: h.abi, data });
      calls.push(`${functionName}@${(params as unknown[])[1]}`);
      return encodeFunctionResult({ abi: h.abi, functionName, result: h.fn(functionName, args ?? []) } as never);
    },
  });
  return { client: createPublicClient({ chain: mainnet, transport }), calls };
}

describe("createKairosClient.prepareBuySwap", () => {
  it("quotes at one block, sizes collateral off the twin, and resets a USDT allowance before approving", async () => {
    const { client, calls } = fakeChain({ allowance: 1n });
    const kairos = createKairosClient({ publicClient: client });
    const plan = await kairos.prepareBuySwap({ marketId: ID, notional: 100_000_000_000n, account: ME });

    // Twin oracle: -6% at 27 decimals normalises to -6% WAD, larger in magnitude than 5%.
    expect(plan.quote.collateralBaseRate).toBe(pct(-6));
    expect(plan.quote.fixedRate).toBe(pct(5.5));
    const expected = computeSwapQuote({
      market: { ...MARKETS[ID]!, id: ID } as Market,
      notional: 100_000_000_000n,
      baseRate: pct(5),
      twinBaseRate: pct(-6),
      utilFee: pct(0.2),
      riskPremium: pct(0.3),
      availableCollateral: 10n ** 12n,
      protocolFeeRate: pct(0.5),
      blockNumber: 100n,
    });
    expect(plan.quote).toEqual(expected);

    // Every quote input is read at the same pinned block.
    const quoteReads = calls.filter(c => !c.startsWith("allowance"));
    expect(quoteReads.every(c => c.endsWith("@0x64"))).toBe(true);

    expect(plan.calls.map(c => c.functionName)).toEqual(["approve", "approve", "buySwap"]);
    expect(plan.calls[0]!.args).toEqual([deployments["1"].SwapCore, 0n]);
    expect(plan.calls[1]!.args).toEqual([deployments["1"].SwapCore, plan.args.maxTotalIn]);
    expect(plan.calls[2]!.address).toBe(deployments["1"].SwapCore);
  });

  it("skips approval when the allowance already covers the cap", async () => {
    const { client } = fakeChain({ allowance: 2n ** 255n });
    const plan = await createKairosClient({ publicClient: client }).prepareBuySwap({
      marketId: ID,
      notional: 100_000_000_000n,
      account: ME,
    });
    expect(plan.calls.map(c => c.functionName)).toEqual(["buySwap"]);
  });

  it("defaults to listed markets and pairs them", async () => {
    const { client } = fakeChain({ allowance: 0n });
    const pairs = await createKairosClient({ publicClient: client }).getMarketPairs({ marketIds: [ID, TWIN] });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.payFixed?.id).toBe(ID);
    expect(pairs[0]!.receiveFixed?.id).toBe(TWIN);
  });

  it("refuses an unsupported chain and send without a wallet", async () => {
    const { client } = fakeChain({ allowance: 0n });
    expect(() => createKairosClient({ publicClient: client, chainId: 10 })).toThrow(/chainId 10 does not match/);
    expect(() => createKairosClient({ publicClient: client }).send([])).toThrow(/walletClient/);
  });
});

describe("safety checks", () => {
  it("refuses a negative base rate on a Cumulative market (E512) but not on a spot market", async () => {
    const neg = fakeChain({ allowance: 0n, convention: 0, baseRate: -pct(1) });
    await expect(
      createKairosClient({ publicClient: neg.client }).getSwapQuote({ marketId: ID, notional: 10n ** 11n }),
    ).rejects.toThrow(/E512/);
    const spot = fakeChain({ allowance: 0n, convention: 1, baseRate: -pct(1) });
    const q = await createKairosClient({ publicClient: spot.client }).getSwapQuote({ marketId: ID, notional: 10n ** 11n });
    expect(q.baseRate).toBe(-pct(1));
  });

  it("rejects a chainId that disagrees with the client's chain", () => {
    const { client } = fakeChain({ allowance: 0n });
    expect(() => createKairosClient({ publicClient: client, chainId: 8453 })).toThrow(/does not match/);
  });

  it("prepareSettle validates batch size", () => {
    const { client } = fakeChain({ allowance: 0n });
    const kairos = createKairosClient({ publicClient: client });
    expect(() => kairos.prepareSettle([ID], 0)).toThrow(/batchSize/);
    expect(kairos.prepareSettle([ID, ID, ID], 2)).toHaveLength(2);
  });
});

describe("prepareRedeem", () => {
  const fns = async (state: Parameters<typeof fakeChain>[0]) =>
    (await createKairosClient({ publicClient: fakeChain(state).client }).prepareRedeem(7n)).map(c => c.functionName);

  it("settles before redeeming an expired, unsettled position (no speculative claim: it reverts E400 on 0)", async () => {
    expect(await fns({ allowance: 0n, settled: false })).toEqual(["settle", "redeem"]);
  });
  it("claims escrow only when some is held", async () => {
    expect(await fns({ allowance: 0n, settled: true, escrow: 5n })).toEqual(["claimEscrow", "redeem"]);
    expect(await fns({ allowance: 0n, settled: true })).toEqual(["redeem"]);
  });
});
