const KairosMarketAdapterJSON = {
  "abi": [
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "bytes32", "name": "marketId", "type": "bytes32" },
        { "indexed": false, "internalType": "uint256", "name": "assets", "type": "uint256" },
        { "indexed": false, "internalType": "uint256", "name": "sharesReceived", "type": "uint256" }
      ],
      "name": "Allocated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "bytes32", "name": "marketId", "type": "bytes32" },
        { "indexed": false, "internalType": "uint256", "name": "assets", "type": "uint256" },
        { "indexed": false, "internalType": "uint256", "name": "sharesBurned", "type": "uint256" }
      ],
      "name": "Deallocated",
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

export const KairosMarketAdapterAbi = KairosMarketAdapterJSON;
