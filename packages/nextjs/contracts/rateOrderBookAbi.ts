// Generated from packages/hardhat/out/RateOrderBook.sol/RateOrderBook.json — regenerate when the contract ABI changes.
export const RATE_ORDER_BOOK_ABI = [
  {
    type: "constructor",
    inputs: [
      {
        name: "cfg",
        type: "tuple",
        internalType: "struct IRateOrderBookCore.Config",
        components: [
          {
            name: "indexSource",
            type: "address",
            internalType: "address",
          },
          {
            name: "collateralToken",
            type: "address",
            internalType: "address",
          },
          {
            name: "owner",
            type: "address",
            internalType: "address",
          },
          {
            name: "treasury",
            type: "address",
            internalType: "address",
          },
          {
            name: "seriesLength",
            type: "uint32",
            internalType: "uint32",
          },
          {
            name: "seriesSpacing",
            type: "uint32",
            internalType: "uint32",
          },
          {
            name: "expiryOffset",
            type: "uint32",
            internalType: "uint32",
          },
          {
            name: "cutoff",
            type: "uint32",
            internalType: "uint32",
          },
          {
            name: "tickSize",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "maxTick",
            type: "uint16",
            internalType: "uint16",
          },
          {
            name: "minOrderNotional",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "takerFeeRate",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "makerRebateRate",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "maxOpenInterest",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "bandHalfWidth",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "maxTotalCollateral",
            type: "uint128",
            internalType: "uint128",
          },
        ],
      },
      {
        name: "seedTimestamp",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "seedIndex",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "CHECKPOINT_RING",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "CHECKPOINT_SPACING",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_BAND_CHECKPOINT_AGE",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_BAND_HALF_WIDTH",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_FILLS",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_SERIES_LENGTH",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_TAKER_FEE_RATE",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MAX_VISITS",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MIN_BAND_CHECKPOINT_AGE",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MIN_BAND_HALF_WIDTH",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "MIN_ORDER_LIFETIME",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "ORACLE_FAILURE_GRACE",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "TARGET_BAND_CHECKPOINT_AGE",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "acceptOwnership",
    inputs: [],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "bandHalfWidth",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "bestTick",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "side",
        type: "uint8",
        internalType: "enum IRateOrderBookCore.Side",
      },
    ],
    outputs: [
      {
        name: "found",
        type: "bool",
        internalType: "bool",
      },
      {
        name: "tick",
        type: "uint16",
        internalType: "uint16",
      },
      {
        name: "total",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "cancel",
    inputs: [
      {
        name: "orderIds",
        type: "uint64[]",
        internalType: "uint64[]",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "checkpointCount",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "claim",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "to",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [
      {
        name: "amount",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "claimInto",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "toExpiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "amount",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "cleanExpired",
    inputs: [
      {
        name: "orderIds",
        type: "uint64[]",
        internalType: "uint64[]",
      },
    ],
    outputs: [
      {
        name: "removed",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "collateralToken",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "contract IERC20",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "collectFees",
    inputs: [],
    outputs: [
      {
        name: "amount",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "cutoff",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint32",
        internalType: "uint32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "deposit",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "amount",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "expiryOffset",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint32",
        internalType: "uint32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "finalize",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "getAccount",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "account",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "tuple",
        internalType: "struct IRateOrderBookCore.Account",
        components: [
          {
            name: "collateral",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "fixedCash",
            type: "int256",
            internalType: "int256",
          },
          {
            name: "indexUnits",
            type: "int256",
            internalType: "int256",
          },
          {
            name: "restingLossLo",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "restingLossHi",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "claimed",
            type: "bool",
            internalType: "bool",
          },
        ],
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "getLevel",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "side",
        type: "uint8",
        internalType: "enum IRateOrderBookCore.Side",
      },
      {
        name: "tick",
        type: "uint16",
        internalType: "uint16",
      },
    ],
    outputs: [
      {
        name: "head",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "tail",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "total",
        type: "uint128",
        internalType: "uint128",
      },
      {
        name: "active",
        type: "bool",
        internalType: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "getOrder",
    inputs: [
      {
        name: "orderId",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "",
        type: "tuple",
        internalType: "struct IRateOrderBookCore.Order",
        components: [
          {
            name: "owner",
            type: "address",
            internalType: "address",
          },
          {
            name: "expiry",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "tick",
            type: "uint16",
            internalType: "uint16",
          },
          {
            name: "side",
            type: "uint8",
            internalType: "enum IRateOrderBookCore.Side",
          },
          {
            name: "goodTill",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "prev",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "next",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "remaining",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "lossLo",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "lossHi",
            type: "uint128",
            internalType: "uint128",
          },
        ],
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "getSeries",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "",
        type: "tuple",
        internalType: "struct IRateOrderBook.Series",
        components: [
          {
            name: "openedAt",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "preTimestamp",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "postTimestamp",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "finalized",
            type: "bool",
            internalType: "bool",
          },
          {
            name: "fallbackSettled",
            type: "bool",
            internalType: "bool",
          },
          {
            name: "takerFeeRate",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "makerRebateRate",
            type: "uint64",
            internalType: "uint64",
          },
          {
            name: "maxOpenInterest",
            type: "uint128",
            internalType: "uint128",
          },
          {
            name: "bandCentre",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "indexOpen",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "indexLo",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "indexHi",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "preIndex",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "postIndex",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "settlementIndex",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "indexUnitsPos",
            type: "uint256",
            internalType: "uint256",
          },
        ],
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "indexSource",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "contract ICumulativeIndexSource",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "latestCheckpoint",
    inputs: [],
    outputs: [
      {
        name: "timestamp",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "index",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "makerRebateRate",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "marginUsed",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "account",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [
      {
        name: "used",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "maxOpenInterest",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "maxTick",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint16",
        internalType: "uint16",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "maxTotalCollateral",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "minOrderNotional",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "multicall",
    inputs: [
      {
        name: "data",
        type: "bytes[]",
        internalType: "bytes[]",
      },
    ],
    outputs: [
      {
        name: "results",
        type: "bytes[]",
        internalType: "bytes[]",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "nextOrderId",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "openInterest",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "openSeries",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "owner",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "pause",
    inputs: [],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "paused",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "bool",
        internalType: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "pendingOwner",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "place",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "side",
        type: "uint8",
        internalType: "enum IRateOrderBookCore.Side",
      },
      {
        name: "tick",
        type: "uint16",
        internalType: "uint16",
      },
      {
        name: "notional",
        type: "uint128",
        internalType: "uint128",
      },
      {
        name: "postOnly",
        type: "bool",
        internalType: "bool",
      },
      {
        name: "goodTill",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "orderId",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "filled",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "poke",
    inputs: [],
    outputs: [
      {
        name: "written",
        type: "bool",
        internalType: "bool",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "pokeSeries",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "previewLock",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "side",
        type: "uint8",
        internalType: "enum IRateOrderBookCore.Side",
      },
      {
        name: "tick",
        type: "uint16",
        internalType: "uint16",
      },
      {
        name: "notional",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    outputs: [
      {
        name: "",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "raiseSeriesOpenInterest",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "maxOpenInterest_",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "renounceOwnership",
    inputs: [],
    outputs: [],
    stateMutability: "pure",
  },
  {
    type: "function",
    name: "requiredCollateral",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "account",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [
      {
        name: "required",
        type: "uint256",
        internalType: "uint256",
      },
      {
        name: "free",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "seriesLength",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint32",
        internalType: "uint32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "seriesSpacing",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint32",
        internalType: "uint32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "setBandHalfWidth",
    inputs: [
      {
        name: "bandHalfWidth_",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "setFees",
    inputs: [
      {
        name: "takerFeeRate_",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "makerRebateRate_",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "setMaxOpenInterest",
    inputs: [
      {
        name: "maxOpenInterest_",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "setMaxTotalCollateral",
    inputs: [
      {
        name: "maxTotalCollateral_",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "setTreasury",
    inputs: [
      {
        name: "treasury_",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "take",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "side",
        type: "uint8",
        internalType: "enum IRateOrderBookCore.Side",
      },
      {
        name: "limitTick",
        type: "uint16",
        internalType: "uint16",
      },
      {
        name: "notional",
        type: "uint128",
        internalType: "uint128",
      },
      {
        name: "minFilled",
        type: "uint128",
        internalType: "uint128",
      },
      {
        name: "maxFills",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    outputs: [
      {
        name: "filled",
        type: "uint128",
        internalType: "uint128",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "takerFeeRate",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "tickSize",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "totalCollateral",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "transferOwnership",
    inputs: [
      {
        name: "newOwner",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "treasury",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "treasuryAccrued",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "unpause",
    inputs: [],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "withdraw",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "amount",
        type: "uint256",
        internalType: "uint256",
      },
      {
        name: "to",
        type: "address",
        internalType: "address",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "event",
    name: "BandHalfWidthSet",
    inputs: [
      {
        name: "bandHalfWidth",
        type: "uint64",
        indexed: false,
        internalType: "uint64",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "Checkpoint",
    inputs: [
      {
        name: "timestamp",
        type: "uint64",
        indexed: false,
        internalType: "uint64",
      },
      {
        name: "index",
        type: "uint256",
        indexed: false,
        internalType: "uint256",
      },
    ],
    anonymous: false,
  },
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
    name: "FeesCollected",
    inputs: [
      {
        name: "treasury",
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
    name: "FeesSet",
    inputs: [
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
    name: "MaxOpenInterestSet",
    inputs: [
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
    name: "MaxTotalCollateralSet",
    inputs: [
      {
        name: "maxTotalCollateral",
        type: "uint128",
        indexed: false,
        internalType: "uint128",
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
    name: "OwnershipTransferStarted",
    inputs: [
      {
        name: "previousOwner",
        type: "address",
        indexed: true,
        internalType: "address",
      },
      {
        name: "newOwner",
        type: "address",
        indexed: true,
        internalType: "address",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "OwnershipTransferred",
    inputs: [
      {
        name: "previousOwner",
        type: "address",
        indexed: true,
        internalType: "address",
      },
      {
        name: "newOwner",
        type: "address",
        indexed: true,
        internalType: "address",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "Paused",
    inputs: [
      {
        name: "account",
        type: "address",
        indexed: false,
        internalType: "address",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "SeriesOpenInterestRaised",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        indexed: true,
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
        type: "uint256",
        indexed: false,
        internalType: "uint256",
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
    name: "SettlementObservation",
    inputs: [
      {
        name: "expiry",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "timestamp",
        type: "uint64",
        indexed: false,
        internalType: "uint64",
      },
      {
        name: "index",
        type: "uint256",
        indexed: false,
        internalType: "uint256",
      },
      {
        name: "afterExpiry",
        type: "bool",
        indexed: false,
        internalType: "bool",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "TreasurySet",
    inputs: [
      {
        name: "treasury",
        type: "address",
        indexed: false,
        internalType: "address",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "Unpaused",
    inputs: [
      {
        name: "account",
        type: "address",
        indexed: false,
        internalType: "address",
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
  {
    type: "error",
    name: "AddressEmptyCode",
    inputs: [
      {
        name: "target",
        type: "address",
        internalType: "address",
      },
    ],
  },
  {
    type: "error",
    name: "AddressInsufficientBalance",
    inputs: [
      {
        name: "account",
        type: "address",
        internalType: "address",
      },
    ],
  },
  {
    type: "error",
    name: "AlreadyClaimed",
    inputs: [],
  },
  {
    type: "error",
    name: "BandExhausted",
    inputs: [],
  },
  {
    type: "error",
    name: "DepositCapExceeded",
    inputs: [],
  },
  {
    type: "error",
    name: "EnforcedPause",
    inputs: [],
  },
  {
    type: "error",
    name: "ExpectedPause",
    inputs: [],
  },
  {
    type: "error",
    name: "FailedInnerCall",
    inputs: [],
  },
  {
    type: "error",
    name: "FillBelowMinimum",
    inputs: [],
  },
  {
    type: "error",
    name: "IndexRollback",
    inputs: [],
  },
  {
    type: "error",
    name: "IndexUnavailable",
    inputs: [],
  },
  {
    type: "error",
    name: "InsolventAccount",
    inputs: [],
  },
  {
    type: "error",
    name: "InsufficientCollateral",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidBandHalfWidth",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidConfig",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidFees",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidGoodTill",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidMaxFills",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidNotional",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidRecipient",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidSeed",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidTick",
    inputs: [],
  },
  {
    type: "error",
    name: "MathOverflowedMulDiv",
    inputs: [],
  },
  {
    type: "error",
    name: "MisalignedExpiry",
    inputs: [],
  },
  {
    type: "error",
    name: "NoBandCheckpoint",
    inputs: [],
  },
  {
    type: "error",
    name: "NoSettlementObservation",
    inputs: [],
  },
  {
    type: "error",
    name: "NotExpired",
    inputs: [],
  },
  {
    type: "error",
    name: "NotOrderOwner",
    inputs: [],
  },
  {
    type: "error",
    name: "OpenInterestCap",
    inputs: [],
  },
  {
    type: "error",
    name: "OpenInterestNotRaised",
    inputs: [],
  },
  {
    type: "error",
    name: "OwnableInvalidOwner",
    inputs: [
      {
        name: "owner",
        type: "address",
        internalType: "address",
      },
    ],
  },
  {
    type: "error",
    name: "OwnableUnauthorizedAccount",
    inputs: [
      {
        name: "account",
        type: "address",
        internalType: "address",
      },
    ],
  },
  {
    type: "error",
    name: "ReentrancyGuardReentrantCall",
    inputs: [],
  },
  {
    type: "error",
    name: "RenounceDisabled",
    inputs: [],
  },
  {
    type: "error",
    name: "SafeCastOverflowedUintDowncast",
    inputs: [
      {
        name: "bits",
        type: "uint8",
        internalType: "uint8",
      },
      {
        name: "value",
        type: "uint256",
        internalType: "uint256",
      },
    ],
  },
  {
    type: "error",
    name: "SafeCastOverflowedUintToInt",
    inputs: [
      {
        name: "value",
        type: "uint256",
        internalType: "uint256",
      },
    ],
  },
  {
    type: "error",
    name: "SafeERC20FailedOperation",
    inputs: [
      {
        name: "token",
        type: "address",
        internalType: "address",
      },
    ],
  },
  {
    type: "error",
    name: "SeriesExists",
    inputs: [],
  },
  {
    type: "error",
    name: "SeriesFinalized",
    inputs: [],
  },
  {
    type: "error",
    name: "SeriesNotFinalized",
    inputs: [],
  },
  {
    type: "error",
    name: "SeriesNotOpen",
    inputs: [],
  },
  {
    type: "error",
    name: "SeriesNotOpenYet",
    inputs: [],
  },
  {
    type: "error",
    name: "TradingClosed",
    inputs: [],
  },
  {
    type: "error",
    name: "UnknownOrder",
    inputs: [],
  },
  {
    type: "error",
    name: "WouldCross",
    inputs: [],
  },
  {
    type: "error",
    name: "ZeroAddress",
    inputs: [],
  },
  {
    type: "error",
    name: "ZeroAmount",
    inputs: [],
  },
] as const;
