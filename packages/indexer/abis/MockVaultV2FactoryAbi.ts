const MockVaultV2FactoryJSON = {
  "abi": [
    {
      "anonymous": false,
      "inputs": [
        { "indexed": false, "internalType": "address", "name": "owner", "type": "address" },
        { "indexed": false, "internalType": "address", "name": "asset", "type": "address" },
        { "indexed": false, "internalType": "bytes32", "name": "salt", "type": "bytes32" },
        { "indexed": false, "internalType": "address", "name": "newVaultV2", "type": "address" }
      ],
      "name": "CreateVaultV2",
      "type": "event"
    }
  ],
  "addresses": {
    "base": "0x1Cc8f88e5ef40CE9e0d4425B9E83C63DB959b2b1",
    "sepolia": "0xD062C2E3741751a95734a055e463f63CC96b90A4"
  },
  "startBlocks": {
    "base": 36800672,
    "sepolia": 11558817
  }
} as const;

export const MockVaultV2FactoryAbi = MockVaultV2FactoryJSON;
