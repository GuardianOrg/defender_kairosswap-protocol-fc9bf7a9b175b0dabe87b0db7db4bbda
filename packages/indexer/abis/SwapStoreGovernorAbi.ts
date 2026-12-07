// Events-only ABI for SwapStoreGovernor — the indexer only watches governance
// events; no functions are called. Generated from the compiled artifact
// (out/SwapStoreGovernor.sol). Base has no governor yet: the legacy Base deploy
// predates the SwapStore/Governor topology and joins at the planned redeploy.
export const SwapStoreGovernorAbi = {
  abi: [
  {
    "type": "event",
    "name": "GuardianRetired",
    "inputs": [],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "GuardianTransferred",
    "inputs": [
      {
        "name": "oldGuardian",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "newGuardian",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ImplementationActivated",
    "inputs": [
      {
        "name": "oldImplementation",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "newImplementation",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "generation",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ImplementationCancelled",
    "inputs": [
      {
        "name": "cancelledImplementation",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ImplementationQueued",
    "inputs": [
      {
        "name": "newImplementation",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "activationTime",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "OwnershipTransferCancelled",
    "inputs": [],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "OwnershipTransferQueued",
    "inputs": [
      {
        "name": "newOwner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "activationTime",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "OwnershipTransferStarted",
    "inputs": [
      {
        "name": "previousOwner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "newOwner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "OwnershipTransferred",
    "inputs": [
      {
        "name": "previousOwner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "newOwner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "RenounceUpgradabilityCancelled",
    "inputs": [],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "RenounceUpgradabilityQueued",
    "inputs": [
      {
        "name": "activationTime",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "UpgradabilityRenounced",
    "inputs": [],
    "anonymous": false
  }
] as const,
  addresses: {
    // 2026-08-28 Base SwapStore redeploy
    base: "0x10Ac3b13c115CcEEB9D3dD28f7b31e662AaA3771",
    sepolia: "0x4fBBCEAAb33143fe8052eeFEECbfdCc48264074a",
    // 2026-08-28 mainnet SwapStore bootstrap deploy
    mainnet: "0x5eE50B1269158AdE85d3713B2fE9856c9C31Af1E",
  },
  startBlocks: {
    base: 50574624, // contract creation block (record has no receipt; verified via eth_getCode bisection)
    sepolia: 11558794,
    mainnet: 25856185, // receipt block; eth_getCode confirms no code at 25856184
  },
};
