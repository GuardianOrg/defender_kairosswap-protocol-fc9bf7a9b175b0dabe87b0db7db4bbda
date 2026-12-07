const KairosMarketAdapterFactoryJSON = {
  "abi": [
    {
      "anonymous": false,
      "inputs": [
        { "indexed": true, "internalType": "address", "name": "vault", "type": "address" },
        { "indexed": true, "internalType": "address", "name": "adapter", "type": "address" },
        { "indexed": true, "internalType": "address", "name": "asset", "type": "address" },
        { "indexed": false, "internalType": "bytes32", "name": "marketId", "type": "bytes32" }
      ],
      "name": "AdapterCreated",
      "type": "event"
    }
  ],
  "addresses": {
    "base": "0xdd6E94af4C1908A41Fe069443097f80d877A20b4",
    "sepolia": "0x33A6c7fdBF6231D433590D4cfB8409Cd4FBc89FD"
  },
  "startBlocks": {
    "base": 36800672,
    "sepolia": 11558814
  }
} as const;

export const KairosMarketAdapterFactoryAbi = KairosMarketAdapterFactoryJSON;
