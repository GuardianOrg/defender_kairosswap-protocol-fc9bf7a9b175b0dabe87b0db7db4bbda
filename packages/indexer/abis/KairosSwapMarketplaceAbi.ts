// KairosSwapMarketplace: the events the exchange app (kairosswap/exchange) reads, from its compiled artifact
// (packages/foundry/out/KairosSwapMarketplace.sol/KairosSwapMarketplace.json). Sepolia only for now; a new chain's
// deployment adds its address and creation block here and a source in ponder.config.ts.
export const KairosSwapMarketplaceAbi = {
  abi: [
    {
      "type": "event",
      "name": "ListingCreated",
      "inputs": [
        {
          "name": "tokenId",
          "type": "uint256",
          "indexed": true,
          "internalType": "uint256"
        },
        {
          "name": "swapId",
          "type": "bytes32",
          "indexed": true,
          "internalType": "bytes32"
        },
        {
          "name": "marketId",
          "type": "bytes32",
          "indexed": true,
          "internalType": "bytes32"
        },
        {
          "name": "seller",
          "type": "address",
          "indexed": false,
          "internalType": "address"
        },
        {
          "name": "mode",
          "type": "uint8",
          "indexed": false,
          "internalType": "enum KairosSwapMarketplace.PricingMode"
        },
        {
          "name": "param",
          "type": "int128",
          "indexed": false,
          "internalType": "int128"
        },
        {
          "name": "floorPrice",
          "type": "uint128",
          "indexed": false,
          "internalType": "uint128"
        },
        {
          "name": "expiresAt",
          "type": "uint64",
          "indexed": false,
          "internalType": "uint64"
        },
        {
          "name": "paymentToken",
          "type": "address",
          "indexed": false,
          "internalType": "address"
        },
        {
          "name": "feeBps",
          "type": "uint16",
          "indexed": false,
          "internalType": "uint16"
        }
      ],
      "anonymous": false
    },
    {
      "type": "event",
      "name": "ListingUpdated",
      "inputs": [
        {
          "name": "tokenId",
          "type": "uint256",
          "indexed": true,
          "internalType": "uint256"
        },
        {
          "name": "mode",
          "type": "uint8",
          "indexed": false,
          "internalType": "enum KairosSwapMarketplace.PricingMode"
        },
        {
          "name": "param",
          "type": "int128",
          "indexed": false,
          "internalType": "int128"
        },
        {
          "name": "floorPrice",
          "type": "uint128",
          "indexed": false,
          "internalType": "uint128"
        },
        {
          "name": "expiresAt",
          "type": "uint64",
          "indexed": false,
          "internalType": "uint64"
        }
      ],
      "anonymous": false
    },
    {
      "type": "event",
      "name": "ListingCancelled",
      "inputs": [
        {
          "name": "tokenId",
          "type": "uint256",
          "indexed": true,
          "internalType": "uint256"
        },
        {
          "name": "caller",
          "type": "address",
          "indexed": true,
          "internalType": "address"
        },
        {
          "name": "stale",
          "type": "bool",
          "indexed": false,
          "internalType": "bool"
        }
      ],
      "anonymous": false
    },
    {
      "type": "event",
      "name": "ListingFilled",
      "inputs": [
        {
          "name": "tokenId",
          "type": "uint256",
          "indexed": true,
          "internalType": "uint256"
        },
        {
          "name": "swapId",
          "type": "bytes32",
          "indexed": true,
          "internalType": "bytes32"
        },
        {
          "name": "buyer",
          "type": "address",
          "indexed": true,
          "internalType": "address"
        },
        {
          "name": "seller",
          "type": "address",
          "indexed": false,
          "internalType": "address"
        },
        {
          "name": "price",
          "type": "uint256",
          "indexed": false,
          "internalType": "uint256"
        },
        {
          "name": "fmv",
          "type": "uint256",
          "indexed": false,
          "internalType": "uint256"
        },
        {
          "name": "fee",
          "type": "uint256",
          "indexed": false,
          "internalType": "uint256"
        },
        {
          "name": "mode",
          "type": "uint8",
          "indexed": false,
          "internalType": "enum KairosSwapMarketplace.PricingMode"
        }
      ],
      "anonymous": false
    },
    {
      "type": "event",
      "name": "MarketplaceFeeForegone",
      "inputs": [
        {
          "name": "tokenId",
          "type": "uint256",
          "indexed": true,
          "internalType": "uint256"
        },
        {
          "name": "seller",
          "type": "address",
          "indexed": false,
          "internalType": "address"
        },
        {
          "name": "amount",
          "type": "uint256",
          "indexed": false,
          "internalType": "uint256"
        }
      ],
      "anonymous": false
    }
  ] as const,
  addresses: {
    sepolia: "0xCC1b37cC1E15Aa7882FCBCc268d1838d38Da3b01" as `0x${string}`,
  },
  startBlocks: { sepolia: 11951314 },
};
