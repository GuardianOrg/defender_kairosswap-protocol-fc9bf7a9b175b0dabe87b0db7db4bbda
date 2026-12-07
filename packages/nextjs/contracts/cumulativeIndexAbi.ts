/** A lending book's index source (its cumulative-index adapter): the index now, and whether it's valid. */
export const CUMULATIVE_INDEX_ABI = [
  {
    type: "function",
    name: "getCumulativeIndex",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "cumulativeIndex", type: "uint256" },
      { name: "isValid", type: "bool" },
    ],
  },
] as const;
