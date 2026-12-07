const KairosBuyerAdapterFactoryJSON = {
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
    "base": "0x5Ea0f9Cd3CC7D0678842f77eB65Bf717a820DC15",
    "sepolia": "0x50C06Fb77C690F2807D9222e6c2b5adF2Fc5e1a0"
  },
  "startBlocks": {
    "base": 36800672,
    "sepolia": 11558816
  }
} as const;

export const KairosBuyerAdapterFactoryAbi = KairosBuyerAdapterFactoryJSON;
