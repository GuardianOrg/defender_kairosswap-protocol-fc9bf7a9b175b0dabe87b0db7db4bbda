// RateOrderBook: the events Krystals scoring and the open order book read, from packages/hardhat/deployments/base/RateOrderBook_usdc.json
// (identical on every RateOrderBook deployment). The books on Base, and Sepolia's test book.
export const RateOrderBookAbi = {
  abi: [
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "account",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "to",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "Claimed",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "account",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "Deposited",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "orderId",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "maker",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "taker",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "enum IRateOrderBookCore.Side",
          "name": "makerSide",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint16",
          "name": "tick",
          "type": "uint16"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "notional",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "indexAtFill",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "fixedLeg",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "indexUnits",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "fee",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "rebate",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "releasedLo",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "releasedHi",
          "type": "uint128"
        }
      ],
      "name": "Filled",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "rawIndex",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "settlementIndex",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "fallbackUsed",
          "type": "bool"
        }
      ],
      "name": "Finalized",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "orderId",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "owner",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "enum IRateOrderBookCore.CancelReason",
          "name": "reason",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "remaining",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "releasedLo",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "releasedHi",
          "type": "uint128"
        }
      ],
      "name": "OrderCancelled",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "orderId",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "owner",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "enum IRateOrderBookCore.Side",
          "name": "side",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint16",
          "name": "tick",
          "type": "uint16"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "notional",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "goodTill",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "lossLo",
          "type": "uint128"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "lossHi",
          "type": "uint128"
        }
      ],
      "name": "OrderPlaced",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "indexOpen",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "indexLo",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "indexHi",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "bandCentre",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "takerFeeRate",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "makerRebateRate",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint128",
          "name": "maxOpenInterest",
          "type": "uint128"
        }
      ],
      "name": "SeriesOpened",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "uint64",
          "name": "expiry",
          "type": "uint64"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "account",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "to",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "Withdrawn",
      "type": "event"
    }
  ] as const,
  // Every book per chain, kUSD (test collateral) and USDC alike: the indexer records them all, and the
  // krystals lambda decides which earn (season1.ts ORDER_BOOKS). The app reads a book's orders and fills
  // from here only on a chain listed (orderBookReads.ts INDEXED_CHAIN_IDS).
  addresses: {
    base: [
      "0xBbD6285829D2a4D1D2ADed70824cd006D890d31d", // RateOrderBook (kUSD)
      "0x3e768b3EC67b6DA39533734BD3DbF9368A129Fc7", // RateOrderBook_compound_usdc_borrow (kUSD)
      "0x97eafa02bADB2af87dD549548B814ff853A52469", // RateOrderBook_usdc
      "0x38878f0d4992067dD8349b7Fe0814273e84a4Bef", // RateOrderBook_compound_usdc_borrow_usdc
      "0xc85F2dADDe91925763Fe3C29630A46d83D782E8e", // RateOrderBook_aave_usdc_borrow_7d_usdc (block 53516860)
      "0x77e3A22cE0e838f3d1aCb6eAe673183C0Dce4025", // RateOrderBook_compound_usdc_borrow_7d_usdc (block 53516866)
    ] as `0x${string}`[],
    sepolia: [
      "0xE50049b5dAeF6A9f59a8A28D2Ab8B1611E585c95", // RateOrderBook_mock (kUSD)
    ] as `0x${string}`[],
  },
  startBlocks: { base: 52865510, sepolia: 11999748 },
};
