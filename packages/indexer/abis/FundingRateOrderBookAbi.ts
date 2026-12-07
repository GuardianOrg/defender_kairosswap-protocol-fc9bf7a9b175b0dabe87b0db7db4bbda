// FundingRateOrderBook: the same events as RateOrderBook (RateOrderBookAbi.ts) except SeriesOpened, whose bandCentre
// is signed here (int256: funding and borrow-rate spreads can be negative), so its topic differs and the funding-kind
// books need their own contract entry. From the FundingRateOrderBook artifact. The books are Base only for now.
export const FundingRateOrderBookAbi = {
  abi: [
    {
      type: "event",
      name: "Claimed",
      inputs: [
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "account",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "to",
          type: "address",
          indexed: false,
          internalType: "address",
        },
        {
          name: "amount",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "Deposited",
      inputs: [
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "account",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "amount",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "Filled",
      inputs: [
        {
          name: "orderId",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "maker",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "taker",
          type: "address",
          indexed: false,
          internalType: "address",
        },
        {
          name: "makerSide",
          type: "uint8",
          indexed: false,
          internalType: "enum IRateOrderBookCore.Side",
        },
        {
          name: "tick",
          type: "uint16",
          indexed: false,
          internalType: "uint16",
        },
        {
          name: "notional",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "indexAtFill",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "fixedLeg",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "indexUnits",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "fee",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "rebate",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "releasedLo",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "releasedHi",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "Finalized",
      inputs: [
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "rawIndex",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "settlementIndex",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "fallbackUsed",
          type: "bool",
          indexed: false,
          internalType: "bool",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "OrderCancelled",
      inputs: [
        {
          name: "orderId",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "owner",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "reason",
          type: "uint8",
          indexed: false,
          internalType: "enum IRateOrderBookCore.CancelReason",
        },
        {
          name: "remaining",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "releasedLo",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "releasedHi",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "OrderPlaced",
      inputs: [
        {
          name: "orderId",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "owner",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "side",
          type: "uint8",
          indexed: false,
          internalType: "enum IRateOrderBookCore.Side",
        },
        {
          name: "tick",
          type: "uint16",
          indexed: false,
          internalType: "uint16",
        },
        {
          name: "notional",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "goodTill",
          type: "uint64",
          indexed: false,
          internalType: "uint64",
        },
        {
          name: "lossLo",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
        {
          name: "lossHi",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "SeriesOpened",
      inputs: [
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "indexOpen",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "indexLo",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "indexHi",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
        {
          name: "bandCentre",
          type: "int256",
          indexed: false,
          internalType: "int256",
        },
        {
          name: "takerFeeRate",
          type: "uint64",
          indexed: false,
          internalType: "uint64",
        },
        {
          name: "makerRebateRate",
          type: "uint64",
          indexed: false,
          internalType: "uint64",
        },
        {
          name: "maxOpenInterest",
          type: "uint128",
          indexed: false,
          internalType: "uint128",
        },
      ],
      anonymous: false,
    },
    {
      type: "event",
      name: "Withdrawn",
      inputs: [
        {
          name: "expiry",
          type: "uint64",
          indexed: true,
          internalType: "uint64",
        },
        {
          name: "account",
          type: "address",
          indexed: true,
          internalType: "address",
        },
        {
          name: "to",
          type: "address",
          indexed: false,
          internalType: "address",
        },
        {
          name: "amount",
          type: "uint256",
          indexed: false,
          internalType: "uint256",
        },
      ],
      anonymous: false,
    },
  ] as const,
  // Every Base funding-kind book, kUSD (test collateral) and USDC alike.
  addresses: {
    base: [
      "0x409d7A6473989D14E89f6590e56868CdDc06591f", // FundingRateOrderBook_hl_btc_usdc
      "0xE46d682d71F60C459543c78AA689C381492Ee0A7", // FundingRateOrderBook_hl_eth_usdc
    ] as `0x${string}`[],
  },
  // The earliest listed book's deploy block (0 would backfill Base from genesis).
  startBlocks: { base: 53165246 },
};
