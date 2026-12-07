const KairosBuyerAdapterJSON = {
  "abi": [
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "bytes32", "name": "marketId", "type": "bytes32" },
        { "indexed": true, "internalType": "bytes32", "name": "swapId", "type": "bytes32" },
        { "indexed": false, "internalType": "uint256", "name": "notionalAmount", "type": "uint256" },
        { "indexed": false, "internalType": "uint256", "name": "tokensConsumed", "type": "uint256" },
        { "indexed": false, "internalType": "uint256", "name": "collateralAllocated", "type": "uint256" }
      ],
      "name": "SwapBought",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "bytes32", "name": "swapId", "type": "bytes32" },
        { "indexed": false, "internalType": "uint256", "name": "collateralReleased", "type": "uint256" }
      ],
      "name": "PaymentMade",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "bytes32", "name": "marketId", "type": "bytes32" },
        { "indexed": true, "internalType": "bytes32", "name": "swapId", "type": "bytes32" }
      ],
      "name": "SwapRemoved",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        { "indexed": false, "internalType": "uint256", "name": "amount", "type": "uint256" }
      ],
      "name": "Swept",
      "type": "event"
    }
  ]
} as const;

export const KairosBuyerAdapterAbi = KairosBuyerAdapterJSON;
