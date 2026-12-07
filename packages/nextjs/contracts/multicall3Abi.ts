/** Multicall3's block-time view: read in the same multicall as another view, it is that view's block's time. */
export const MULTICALL3_TIMESTAMP_ABI = [
  {
    type: "function",
    name: "getCurrentBlockTimestamp",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "timestamp", type: "uint256" }],
  },
] as const;
